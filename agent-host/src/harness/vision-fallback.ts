// Harness Kit: images for a model that takes none (model harness, ADR-0147). When the user chose
// a vision model (`ModelPreferences.vision`) and the session's model does not take images, every
// image in the conversation (attached by the user, returned by a tool such as Read, or left in
// the history from a model that took them) reaches the session's model as the vision model's
// description. Only the request copy changes: the session file keeps the images, so a later model
// that takes images gets them again.
//
// Each image is described once: descriptions are kept by the image's content hash, in memory
// and on the branch (`piarc.imageDescription`, so a reopened session does not ask again). A
// failure is remembered for this process and the image reads as a note saying why. At most
// `MAX_NEW_PER_REQUEST` new images are described before one request; the rest read as a note
// and are described with the next requests. Usage counts toward the turn as purpose `vision`.
import { createHash } from 'node:crypto';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, ImageContent, Model, TextContent } from '@earendil-works/pi-ai';
import type { ExtensionFactory, SessionManager } from '@earendil-works/pi-coding-agent';

import { isObject } from '../runtime/items.js';
import {
  describedImage,
  IMAGE_SOURCE,
  UNDESCRIBED,
  undescribedImage,
  VISION_SYSTEM,
  visionPrompt,
} from './prompts/vision.js';

/** Branch entry: one image's description. */
export const IMAGE_DESCRIPTION_ENTRY = 'piarc.imageDescription';

/** New images described before one request, at most. */
export const MAX_NEW_PER_REQUEST = 16;
/** Descriptions requested at once. */
const PARALLEL = 3;
/** The longest description, in tokens. */
export const DESCRIPTION_TOKENS = 1_024;

export interface DescribeRequest {
  readonly image: ImageContent;
  readonly system: string;
  readonly prompt: string;
  readonly model: Model<Api>;
  readonly maxTokens: number;
  readonly signal: AbortSignal;
}

export interface VisionFallbackOptions {
  readonly manager: SessionManager;
  /** The model the next request goes to, and whether it takes images (the user's setting). */
  readonly sessionModel: () => Model<Api> | undefined;
  readonly takesImages: (model: Model<Api>) => boolean;
  /** The user's vision model, when it is configured and usable. */
  readonly visionModel: () => Model<Api> | undefined;
  /** One request to the vision model; resolves to its answer. */
  readonly describe: (request: DescribeRequest) => Promise<string>;
  readonly canonical: (tool: string) => string;
  readonly log: (line: string) => void;
}

/** The content hash an image is described under. */
export function imageHash(image: ImageContent): string {
  return createHash('sha256').update(image.mimeType).update('\0').update(image.data).digest('hex');
}

interface Found {
  readonly hash: string;
  readonly image: ImageContent;
  readonly source: string;
}

type Block = TextContent | ImageContent | { readonly type: string };

function isImage(block: unknown): block is ImageContent {
  return (
    isObject(block) &&
    block.type === 'image' &&
    typeof block.data === 'string' &&
    typeof block.mimeType === 'string'
  );
}

/** The images of `messages` with where each came from, in order. */
export function imagesIn(
  messages: readonly AgentMessage[],
  canonical: (tool: string) => string,
): Found[] {
  const found: Found[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'toolResult') continue;
    const content: unknown = message.content;
    if (!Array.isArray(content)) continue;
    const source =
      message.role === 'user' ? IMAGE_SOURCE.user : IMAGE_SOURCE.tool(canonical(message.toolName));
    for (const block of content as readonly unknown[]) {
      if (isImage(block)) found.push({ hash: imageHash(block), image: block, source });
    }
  }
  return found;
}

/** `messages` with every image replaced by the text `textOf` gives for it. */
export function replaceImages(
  messages: readonly AgentMessage[],
  textOf: (hash: string) => string,
): AgentMessage[] {
  return messages.map((message) => {
    if (message.role !== 'user' && message.role !== 'toolResult') return message;
    const content: unknown = message.content;
    if (!Array.isArray(content) || !(content as readonly unknown[]).some(isImage)) return message;
    const replaced = (content as readonly Block[]).map((block) =>
      isImage(block) ? { type: 'text' as const, text: textOf(imageHash(block)) } : block,
    );
    return { ...message, content: replaced } as AgentMessage;
  });
}

/** One session's image descriptions. */
export class VisionFallback {
  readonly #o: VisionFallbackOptions;
  /** Descriptions by image hash: the branch's records, then this process's. */
  #described: Map<string, string> | undefined;
  /** Images the vision model could not describe in this process, with why. */
  readonly #failed = new Map<string, string>();

  constructor(options: VisionFallbackOptions) {
    this.#o = options;
  }

  /** Whether the session's next request gets descriptions instead of images. */
  active(): boolean {
    const model = this.#o.sessionModel();
    return (
      model !== undefined && !this.#o.takesImages(model) && this.#o.visionModel() !== undefined
    );
  }

  #known(): Map<string, string> {
    if (this.#described !== undefined) return this.#described;
    const described = new Map<string, string>();
    for (const entry of this.#o.manager.getBranch()) {
      if (entry.type !== 'custom' || entry.customType !== IMAGE_DESCRIPTION_ENTRY) continue;
      const data: unknown = entry.data;
      if (isObject(data) && typeof data.hash === 'string' && typeof data.text === 'string')
        described.set(data.hash, data.text);
    }
    this.#described = described;
    return described;
  }

  /** Describes the images of `messages` not described yet; returns the messages to send. */
  async prepare(
    messages: readonly AgentMessage[],
    signal: AbortSignal | undefined,
  ): Promise<AgentMessage[] | undefined> {
    if (!this.active()) return undefined;
    const model = this.#o.visionModel();
    if (model === undefined) return undefined;
    const found = imagesIn(messages, this.#o.canonical);
    if (found.length === 0) return undefined;
    const known = this.#known();
    const pending = new Map<string, Found>();
    for (const image of found) {
      if (!known.has(image.hash) && !this.#failed.has(image.hash) && !pending.has(image.hash))
        pending.set(image.hash, image);
    }
    const now = [...pending.values()].slice(0, MAX_NEW_PER_REQUEST);
    await this.#describeAll(now, model, signal ?? AbortSignal.timeout(120_000));
    return replaceImages(messages, (hash) => {
      const text = known.get(hash);
      if (text !== undefined) return text;
      const failure = this.#failed.get(hash);
      return undescribedImage(
        failure === undefined ? UNDESCRIBED.limit : UNDESCRIBED.failed(failure),
      );
    });
  }

  async #describeAll(
    images: readonly Found[],
    model: Model<Api>,
    signal: AbortSignal,
  ): Promise<void> {
    const ref = `${model.provider}/${model.id}`;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < images.length) {
        const image = images[next];
        next += 1;
        if (image === undefined) return;
        signal.throwIfAborted();
        try {
          const answer = await this.#o.describe({
            image: image.image,
            system: VISION_SYSTEM,
            prompt: visionPrompt(image.source),
            model,
            maxTokens: DESCRIPTION_TOKENS,
            signal,
          });
          const text = describedImage(
            ref,
            answer.trim() === '' ? '(no description)' : answer.trim(),
          );
          this.#known().set(image.hash, text);
          this.#o.manager.appendCustomEntry(IMAGE_DESCRIPTION_ENTRY, {
            hash: image.hash,
            model: ref,
            text,
          });
        } catch (error) {
          if (signal.aborted) throw error;
          const reason = error instanceof Error ? error.message : String(error);
          this.#failed.set(image.hash, reason.slice(0, 200));
          this.#o.log(`vision model ${ref} could not describe an image: ${reason}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, images.length) }, worker));
  }

  /** The extension: describes and replaces before each request. */
  extension: ExtensionFactory = (pi) => {
    pi.on('context', async ({ messages }, ctx) => {
      const prepared = await this.prepare(messages, ctx.signal);
      return prepared === undefined ? undefined : { messages: prepared };
    });
  };
}
