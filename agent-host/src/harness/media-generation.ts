import { MEDIA_DESCRIPTIONS } from './prompts/tools.js';
// The main model orchestrates a paid, separately authorized media task. Core owns credentials,
// references, network access and the receipt; its result never includes media bytes or URLs.
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { isObject } from '../runtime/items.js';
import type { CoreBridge } from '../runtime/core-bridge.js';

export const MEDIA_TOOLS = [
  'GenerateImage',
  'EditImage',
  'GenerateVideo',
  'EditVideo',
  'GenerateSpeech',
  'MediaArtifact',
] as const;
export type MediaToolName = (typeof MEDIA_TOOLS)[number];
const prompt = Type.String({ minLength: 1, maxLength: 1000 });
const source = Type.String({
  description: 'The ID of the original media artifact in this session.',
});
const ratio = Type.Optional(Type.String());
const schemas = {
  MediaArtifact: Type.Object(
    {
      generationId: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
      action: Type.Unsafe<string>({ type: 'string', enum: ['list', 'status', 'prepareCopy'] }),
    },
    { additionalProperties: false },
  ),
  GenerateSpeech: Type.Object(
    {
      prompt,
      voice: Type.Optional(
        Type.String({
          maxLength: 32,
          description: 'Preset voice name supported by the media service. Omit to use its default.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
  GenerateImage: Type.Object({ prompt, ratio }, { additionalProperties: false }),
  EditImage: Type.Object({ prompt, source, ratio }, { additionalProperties: false }),
  GenerateVideo: Type.Object(
    {
      prompt,
      source: Type.Optional(source),
      ratio,
      duration: Type.Optional(Type.Integer({ minimum: 2, maximum: 10 })),
    },
    { additionalProperties: false },
  ),
  EditVideo: Type.Object({ prompt, source }, { additionalProperties: false }),
};

export function mediaRestriction(reason: unknown): string | undefined {
  switch (reason) {
    case 'tokenSharingUnsupported':
      return 'This ChatGPT token-sharing connection supports model requests but has no native image or video generation entitlement.';
    case 'legacyEntitlementUnknown':
      return 'PiArc has no verified image or video authorization for this legacy Codex connection.';
    case 'noSubscriptionRoute':
      return 'The user selected subscription-only media. No subscription media route is available.';
    case 'mcpOnly':
      return 'The user selected MCP for media. Use only an available authorized MCP tool that declares the requested operation.';
    default:
      return undefined;
  }
}

export function mediaTool(
  name: MediaToolName,
  bridge: CoreBridge,
  sessionId: string,
  source = '',
): ToolDefinition {
  return defineTool({
    name,
    label: name,
    description: [MEDIA_DESCRIPTIONS[name], source].filter(Boolean).join(' '),
    parameters: schemas[name],
    async execute(toolCallId, input, signal) {
      const reply = await bridge.request(
        'media/run',
        { sessionId, toolCallId, tool: name, input },
        { timeoutMs: null, ...(signal ? { signal } : {}) },
      );
      if (!isObject(reply) || typeof reply.id !== 'string' || typeof reply.phase !== 'string')
        throw new TypeError('Invalid media receipt');
      const result = {
        ...(name === 'MediaArtifact'
          ? { artifacts: reply.artifacts, artifact: reply.artifact, sourcePath: reply.sourcePath }
          : {}),
        generationId: reply.id,
        phase: reply.phase,
        provider: reply.provider,
        model: reply.model,
        billing: reply.billing,
        reason: reply.reason,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: { media: result },
        isError: ['failed', 'submissionUnknown', 'cancelled'].includes(reply.phase),
      };
    },
  });
}
