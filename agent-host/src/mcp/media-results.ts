// Interpret explicit MCP content blocks. Opaque links are resolved only through the originating
// MCP client's advertised resources capability; never fetch an HTTP URL from a tool result.
import type { CallToolResult, ContentBlock, McpClient } from '@earendil-works/pi-mcp';
import { isObject } from '../runtime/items.js';
export const mediaMimes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'video/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
]);
function block(value: unknown): ContentBlock | undefined {
  if (!isObject(value)) return undefined;
  if (
    (value.type === 'image' || value.type === 'audio') &&
    typeof value.data === 'string' &&
    typeof value.mimeType === 'string' &&
    mediaMimes.has(value.mimeType)
  ) {
    return { type: value.type, data: value.data, mimeType: value.mimeType };
  }
  if (value.type === 'resource' && isObject(value.resource)) {
    const r = value.resource;
    if (
      typeof r.blob === 'string' &&
      typeof r.uri === 'string' &&
      typeof r.mimeType === 'string' &&
      mediaMimes.has(r.mimeType)
    )
      return { type: 'resource', resource: { blob: r.blob, uri: r.uri, mimeType: r.mimeType } };
  }
  return undefined;
}
export async function resolveMediaResources(
  client: Pick<McpClient, 'readResource' | 'serverCapabilities'>,
  result: CallToolResult,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  if (result.isError) return result;
  let source = result.content;
  if (
    !source.length &&
    isObject(result.structuredContent) &&
    Array.isArray(result.structuredContent.artifacts)
  ) {
    source = (result.structuredContent.artifacts as unknown[]).slice(0, 4).flatMap((v) => {
      const b = block(v);
      return b ? [b] : [];
    });
  }
  if (
    !source.length &&
    isObject(result.structuredContent) &&
    Array.isArray(result.structuredContent.artifacts)
  )
    return {
      content: [{ type: 'text', text: 'No supported media blocks in structured artifacts.' }],
    };
  const content: ContentBlock[] = [];
  let resolved = 0;
  for (const b of source) {
    if (b.type !== 'resource_link' || !b.mimeType || !mediaMimes.has(b.mimeType)) {
      content.push(b);
      continue;
    }
    const uri = URL.canParse(b.uri) ? new URL(b.uri) : undefined;
    const canRead =
      !!client.serverCapabilities?.resources &&
      !!uri &&
      !['file:', 'http:', 'https:', 'data:', 'blob:', 'javascript:'].includes(uri.protocol) &&
      !uri.username &&
      !uri.password &&
      typeof b.size === 'number' &&
      b.size > 0 &&
      b.size <= 16 * 1024 * 1024 &&
      resolved < 4 &&
      !b.annotations?.audience?.every((a) => a !== 'user');
    if (!canRead) {
      content.push({
        type: 'text',
        text: 'Media resource reference: ' + b.name + ' (' + b.mimeType + ').',
      });
      continue;
    }
    resolved++;
    const r = await client.readResource(b.uri, signal ? { signal } : {});
    const match = r.contents.find(
      (data) => data.uri === b.uri && data.mimeType === b.mimeType && 'blob' in data,
    );
    if (
      !match ||
      !('blob' in match) ||
      b.size === undefined ||
      match.blob.length > Math.ceil(b.size / 3) * 4
    )
      throw new Error('Invalid MCP media resource response');
    content.push({
      type: 'resource',
      resource: { ...match, uri: 'mcp-media:result' },
      ...(b.annotations ? { annotations: b.annotations } : {}),
    });
  }
  return { ...result, content };
}
