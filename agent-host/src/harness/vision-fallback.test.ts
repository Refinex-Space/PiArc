import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import {
  IMAGE_DESCRIPTION_ENTRY,
  imageHash,
  MAX_NEW_PER_REQUEST,
  VisionFallback,
  type DescribeRequest,
} from './vision-fallback.js';

const main = { provider: 'relay', id: 'text-only' } as Model<Api>;
const eyes = { provider: 'vision', id: 'eyes' } as Model<Api>;

function image(data: string) {
  return { type: 'image' as const, data, mimeType: 'image/png' };
}

function conversation(): AgentMessage[] {
  return [
    {
      role: 'user',
      content: [{ type: 'text', text: 'What is wrong here?' }, image('AAAA')],
      timestamp: 0,
    },
    {
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'read',
      content: [{ type: 'text', text: 'Read image file' }, image('BBBB'), image('AAAA')],
      isError: false,
      timestamp: 0,
    },
  ];
}

function fallback(options: {
  manager?: SessionManager;
  takesImages?: boolean;
  vision?: Model<Api> | undefined;
  describe?: (request: DescribeRequest) => Promise<string>;
}) {
  const requests: DescribeRequest[] = [];
  const vision = new VisionFallback({
    manager: options.manager ?? SessionManager.inMemory('/w'),
    sessionModel: () => main,
    takesImages: () => options.takesImages ?? false,
    visionModel: () => ('vision' in options ? options.vision : eyes),
    describe: (request) => {
      requests.push(request);
      return options.describe?.(request) ?? Promise.resolve(`a picture of ${request.image.data}`);
    },
    canonical: (tool) => (tool === 'read' ? 'Read' : tool),
    log: () => undefined,
  });
  return { vision, requests };
}

function texts(messages: readonly AgentMessage[] | undefined): string[] {
  return (messages ?? []).flatMap((message) =>
    (message.role === 'user' || message.role === 'toolResult') && Array.isArray(message.content)
      ? message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
      : [],
  );
}

describe('vision fallback (ADR-0147)', () => {
  it('describes each distinct image once and sends descriptions instead of images', async () => {
    const { vision, requests } = fallback({});
    const messages = conversation();
    const sent = await vision.prepare(messages, undefined);
    expect(requests.map((r) => r.image.data).sort()).toEqual(['AAAA', 'BBBB']);
    expect(requests.find((r) => r.image.data === 'BBBB')?.prompt).toBe(
      'Describe this image. It was returned by the Read tool.',
    );
    expect(requests.every((r) => r.model === eyes && r.maxTokens === 1_024)).toBe(true);
    const sentTexts = texts(sent);
    expect(sentTexts.filter((t) => t.includes('a picture of AAAA'))).toHaveLength(2);
    expect(
      sentTexts.some((t) => t.startsWith('[Image, described by the vision model vision/eyes')),
    ).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('"type":"image"');
    // The session's messages keep their images.
    expect(JSON.stringify(messages)).toContain('"type":"image"');
    // The next request asks for nothing new.
    await vision.prepare(messages, undefined);
    expect(requests).toHaveLength(2);
  });

  it('keeps descriptions on the branch, so a reopened session does not ask again', async () => {
    const manager = SessionManager.inMemory('/w');
    await fallback({ manager }).vision.prepare(conversation(), undefined);
    const records = manager
      .getBranch()
      .filter((entry) => entry.type === 'custom' && entry.customType === IMAGE_DESCRIPTION_ENTRY);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ data: { model: 'vision/eyes' } });
    const reopened = fallback({ manager });
    const sent = await reopened.vision.prepare(conversation(), undefined);
    expect(reopened.requests).toEqual([]);
    expect(texts(sent).some((t) => t.includes('a picture of BBBB'))).toBe(true);
  });

  it('leaves the request alone when the model takes images or no vision model is chosen', async () => {
    expect(
      await fallback({ takesImages: true }).vision.prepare(conversation(), undefined),
    ).toBeUndefined();
    const none = fallback({ vision: undefined });
    expect(none.vision.active()).toBe(false);
    expect(await none.vision.prepare(conversation(), undefined)).toBeUndefined();
    expect(none.requests).toEqual([]);
  });

  it('says why when the vision model fails, without asking again in this process', async () => {
    const { vision, requests } = fallback({
      describe: () => Promise.reject(new Error('401 unauthorized')),
    });
    const sent = await vision.prepare(conversation(), undefined);
    expect(texts(sent)).toContain(
      '[An image is not shown to you: the vision model could not describe it (401 unauthorized).]',
    );
    await vision.prepare(conversation(), undefined);
    expect(requests).toHaveLength(2);
  });

  it(`describes at most ${String(MAX_NEW_PER_REQUEST)} new images per request`, async () => {
    const many: AgentMessage[] = [
      {
        role: 'user',
        content: Array.from({ length: MAX_NEW_PER_REQUEST + 2 }, (_, i) =>
          image(`IMG${String(i)}`),
        ),
        timestamp: 0,
      },
    ];
    const { vision, requests } = fallback({});
    const first = texts(await vision.prepare(many, undefined));
    expect(requests).toHaveLength(MAX_NEW_PER_REQUEST);
    expect(first.filter((t) => t.includes('described with a later request'))).toHaveLength(2);
    const second = texts(await vision.prepare(many, undefined));
    expect(requests).toHaveLength(MAX_NEW_PER_REQUEST + 2);
    expect(second.some((t) => t.includes('later request'))).toBe(false);
  });

  it('hashes by content and type', () => {
    expect(imageHash(image('AAAA'))).toBe(imageHash(image('AAAA')));
    expect(imageHash(image('AAAA'))).not.toBe(
      imageHash({ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }),
    );
  });
});
