import { describe, expect, it, vi } from 'vitest';
import { resolveMediaResources } from './media-results.js';
describe('MCP passive media results', () => {
  it('resolves declared bounded resources only on the originating MCP connection', async () => {
    const readResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'media://own/clip', mimeType: 'video/mp4', blob: 'AAAA' }],
    });
    const r = await resolveMediaResources(
      { readResource, serverCapabilities: { resources: {} } },
      {
        content: [
          {
            type: 'resource_link',
            name: 'Clip',
            uri: 'media://own/clip',
            size: 3,
            mimeType: 'video/mp4',
          },
        ],
      },
    );
    expect(readResource).toHaveBeenCalledTimes(1);
    expect(r.content[0]).toEqual({
      type: 'resource',
      resource: { uri: 'mcp-media:result', mimeType: 'video/mp4', blob: 'AAAA' },
    });
  });
  it('keeps network references out of automatic fetching and does not echo signed URL parameters', async () => {
    const readResource = vi.fn();
    const r = await resolveMediaResources(
      { readResource, serverCapabilities: { resources: {} } },
      {
        content: [
          {
            type: 'resource_link',
            name: 'Result',
            uri: 'https://example.org/result?signature=test-only-token',
            size: 3,
            mimeType: 'audio/mpeg',
          },
        ],
      },
    );
    expect(readResource).not.toHaveBeenCalled();
    expect(JSON.stringify(r.content)).not.toContain('test-only-token');
  });
  it('accepts explicit structured artifacts without leaking unsupported binary structures into model text', async () => {
    const client = { readResource: vi.fn(), serverCapabilities: {} };
    expect(
      (
        await resolveMediaResources(client, {
          content: [],
          structuredContent: {
            artifacts: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }],
          },
        })
      ).content[0],
    ).toMatchObject({ type: 'image' });
    expect(
      JSON.stringify(
        await resolveMediaResources(client, {
          content: [],
          structuredContent: { artifacts: [{ type: 'unknown', data: 'SENSITIVE_PAYLOAD' }] },
        }),
      ),
    ).not.toContain('SENSITIVE_PAYLOAD');
  });
});
