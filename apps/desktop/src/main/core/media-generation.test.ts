import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { IpcHandler } from '../ipc/register.js';
import { IPC_CHANNELS } from '../../shared/ipc.js';
import { Translator } from '../../shared/i18n/index.js';

const webRequest = vi.hoisted(() => ({
  onBeforeRequest:
    vi.fn<
      (
        _filter: unknown,
        listener: (
          details: { url: string; webContentsId: number },
          done: (result: { cancel: boolean }) => void,
        ) => void,
      ) => void
    >(),
}));
vi.mock('electron', () => ({
  BrowserWindow: {},
  dialog: {},
  session: { defaultSession: { webRequest } },
}));
const { mediaRange, generatedMediaResponse, registerMediaGeneration } =
  await import('./media-generation.js');

describe('session artifact range requests', () => {
  it('serves complete, suffix, open-ended and bounded playback reads', () => {
    expect(mediaRange(null, 128)).toEqual([0, 127]);
    expect(mediaRange('bytes=10-', 128)).toEqual([10, 127]);
    expect(mediaRange('bytes=-8', 128)).toEqual([120, 127]);
    expect(mediaRange('bytes=2-4', 128)).toEqual([2, 4]);
    expect(mediaRange('bytes=0-999', 128)).toEqual([0, 127]);
  });
  it('rejects reversed, overflowing and multipart requests', () => {
    for (const value of [
      'bytes=-',
      'bytes=-0',
      'bytes=20-19',
      'bytes=128-',
      'bytes=1-2,5-6',
      'bytes=100000000000000000000-',
      'bytes=0-100000000000000000000',
      'bits=1-3',
    ])
      expect(mediaRange(value, 128)).toBeUndefined();
  });
  it('verifies original bytes, serves exact ranges, rejects other windows and revokes the preview', async () => {
    const data = await mkdtemp(path.join(os.tmpdir(), 'piarc-media-'));
    try {
      const sessionId = 'session-a',
        call = 'paid-call',
        turn = 'turn-a';
      const dir = path.join(data, 'sessions', sessionId, 'media');
      await mkdir(dir, { recursive: true });
      const bytes = Buffer.from('test original media');
      const hash = createHash('sha256').update(bytes).digest('hex');
      await writeFile(path.join(dir, hash), bytes);
      let handler: IpcHandler | undefined;
      registerMediaGeneration(
        (channel, h) => {
          if (channel === IPC_CHANNELS.mediaAdmin) handler = h;
        },
        {
          mediaAdmin: (s) => {
            const target = JSON.parse(s) as { sessionId: string; call: string; turn: string };
            return Promise.resolve(
              JSON.stringify(
                target.sessionId === sessionId && target.call === call && target.turn === turn
                  ? {
                      phase: 'completed',
                      artifact: { hash, mime: 'video/mp4', bytes: bytes.length },
                    }
                  : null,
              ),
            );
          },
        },
        data,
        () => new Translator('en'),
        () => true,
        () => true,
      );
      if (!handler) throw new Error('No media handler');
      const frame = {};
      const owner = Object.assign(new EventEmitter(), {
        id: 31,
        mainFrame: frame,
        isDestroyed: () => false,
      }) as unknown as WebContents;
      const event = { sender: owner, senderFrame: frame } as IpcMainInvokeEvent;
      const target = { op: 'acquire', sessionId, turn, call };
      await expect(handler(event, [{ ...target, sessionId: 'session-b' }])).rejects.toThrow();
      const grant = await handler(event, [target]);
      if (typeof grant !== 'string') throw new Error('Expected a local grant');
      const guard = webRequest.onBeforeRequest.mock.calls.at(-1)?.[1];
      if (!guard) throw new Error('Missing owner guard');
      for (const [id, allowed] of [
        [31, true],
        [32, false],
      ] as const) {
        const verdict = vi.fn();
        guard({ url: grant, webContentsId: id }, verdict);
        expect(verdict).toHaveBeenCalledWith({ cancel: !allowed });
      }
      const part = generatedMediaResponse(new Request(grant, { headers: { Range: 'bytes=5-12' } }));
      expect(part.status).toBe(206);
      expect(part.headers.get('Content-Range')).toBe('bytes 5-12/' + String(bytes.length));
      expect(await part.text()).toBe('original');
      expect(
        generatedMediaResponse(new Request(grant, { headers: { Range: 'bytes=400-' } })).status,
      ).toBe(416);
      await handler(event, [{ op: 'release', url: grant }]);
      expect(generatedMediaResponse(new Request(grant)).status).toBe(404);
      await writeFile(path.join(dir, hash), Buffer.alloc(bytes.length));
      await expect(handler(event, [target])).rejects.toThrow('digest');
    } finally {
      await rm(data, { recursive: true, force: true });
    }
  });
});
