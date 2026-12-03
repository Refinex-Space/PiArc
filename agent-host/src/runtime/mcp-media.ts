// Transfers binary MCP output through the private temporary file Core reserved for this call.
// The model and the AHP frames never carry the staging path or video/audio bytes.
import { open } from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import type { CallToolResult } from '@earendil-works/pi-mcp';
import type { CoreBridge } from './core-bridge.js';
import { isObject } from './items.js';

import { mediaMimes } from '../mcp/media-results.js';
export interface McpArtifact {
  id: string;
  kind: string;
  index: number;
}
export function mcpMediaWriter(bridge: CoreBridge, agentDir: string, sessionId: string) {
  return async (
    server: string,
    serverTool: string,
    toolCallId: string,
    result: CallToolResult,
    signal?: AbortSignal,
  ) => {
    const media: McpArtifact[] = [];
    if (!/^[\w-]{1,128}$/u.test(sessionId)) throw new Error('Invalid media session');
    for (const block of result.content) {
      if (media.length >= 4) break;
      let mime: string | undefined, data: string | undefined;
      if (block.type === 'image' || block.type === 'audio') {
        mime = block.mimeType;
        data = block.data;
      }
      if (block.type === 'resource' && 'blob' in block.resource) {
        mime = block.resource.mimeType;
        data = block.resource.blob;
      }
      if (
        !mime ||
        !data ||
        !mediaMimes.has(mime) ||
        block.annotations?.audience?.every((a) => a !== 'user')
      )
        continue;
      if (
        data.length > Math.ceil((16 * 1024 * 1024) / 3) * 4 ||
        data.length % 4 !== 0 ||
        /[^A-Za-z0-9+/=]/u.test(data)
      )
        throw new Error('Invalid or oversized MCP media payload');
      const bytes = Buffer.from(data, 'base64');
      const call = (step: Record<string, unknown>) =>
        bridge.request(
          'media/import',
          { sessionId, server, serverTool, toolCallId, step },
          { ...(signal ? { signal } : {}) },
        );
      const reservation = await call({
        op: 'open',
        index: media.length,
        mime,
        bytes: bytes.length,
      });
      if (
        !isObject(reservation) ||
        typeof reservation.ticket !== 'string' ||
        !/^\w[\w-]{1,64}$/u.test(reservation.ticket)
      )
        throw new Error('Invalid media transfer receipt');
      const file = await open(
        path.join(
          path.dirname(agentDir),
          'sessions',
          sessionId,
          'tmp',
          'mcp-media-' + reservation.ticket,
        ),
        constants.O_WRONLY | constants.O_NOFOLLOW,
      );
      try {
        await file.writeFile(bytes, signal ? { signal } : {});
      } finally {
        await file.close();
      }
      const response = await call({ op: 'seal', ticket: reservation.ticket });
      const a = isObject(response) ? response.artifact : undefined;
      if (
        !isObject(a) ||
        typeof a.id !== 'string' ||
        typeof a.kind !== 'string' ||
        a.index !== media.length
      )
        throw new Error('Invalid stored media reference');
      media.push({ id: a.id, kind: a.kind, index: media.length });
    }
    return media;
  };
}
