// The protocol serves only registered resources. Range reads and revocation must also
// behave correctly when the response races a window navigation.
import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { expect, it, vi } from 'vitest';
import { registerReplyMedia, replyMediaResponse } from './reply-media.js';
import type { IpcHandler } from '../ipc/register.js';

function owner(): IpcMainInvokeEvent {
  const sender = Object.assign(new EventEmitter(), { mainFrame: {} }) as unknown as WebContents;
  return { sender, senderFrame: sender.mainFrame } as IpcMainInvokeEvent;
}

function registrar() {
  let handler: IpcHandler | undefined;
  registerReplyMedia((_channel, fn) => {
    handler = fn;
  });
  if (!handler) throw new Error('Missing media registrar');
  return handler;
}

it('binds a media grant to its page and session, and slices a small complete clip for seeking', async () => {
  const register = registrar(),
    page = owner(),
    source = 'https://media.example.org/clip.wav';
  const args = ['session-a', source, 'audio'];
  const grant = await register(page, args);
  if (typeof grant !== 'string') throw new Error('Expected a grant');
  const read = vi
    .fn()
    .mockResolvedValue(
      JSON.stringify({
        data: Buffer.from('abcdefgh').toString('base64'),
        mime: 'audio/wav',
        range: null,
      }),
    );
  const part = await replyMediaResponse(new Request(grant, { headers: { Range: 'bytes=2-5' } }), {
    replyMedia: read,
  });
  expect(part.status).toBe(206);
  expect(part.headers.get('Content-Range')).toBe('bytes 2-5/8');
  expect(await part.text()).toBe('cdef');
  expect(read).toHaveBeenCalledWith('session-a', source, 'audio', '2-5');
  expect(
    (
      await replyMediaResponse(new Request(grant, { method: 'HEAD' }), { replyMedia: read })
    ).headers.get('Content-Length'),
  ).toBe('8');
  expect(read).toHaveBeenCalledTimes(1);
  expect(() => register(owner(), [...args, grant])).toThrow();
  expect(() => register(page, ['session-b', source, 'audio', grant])).toThrow();
  expect(() => register({ ...page, senderFrame: null }, args)).toThrow();
  expect(() => register(page, ['session-a', 'http://media.example.org/clip', 'audio'])).toThrow();
  await register(page, [...args, grant]);
  expect((await replyMediaResponse(new Request(grant), { replyMedia: read })).status).toBe(404);
});

it('drops in-flight bytes when the page is destroyed and caps open-ended ranges', async () => {
  const register = registrar(),
    page = owner();
  const grant = await register(page, ['session-a', 'https://media.example.org/video.mp4', 'video']);
  if (typeof grant !== 'string') throw new Error('Expected a grant');
  const pending = Promise.withResolvers<string>(),
    read = vi.fn(() => pending.promise);
  const fetching = replyMediaResponse(new Request(grant, { headers: { Range: 'bytes=4-' } }), {
    replyMedia: read,
  });
  expect(read).toHaveBeenCalledWith(
    'session-a',
    'https://media.example.org/video.mp4',
    'video',
    '4-1048579',
  );
  page.sender.emit('destroyed');
  pending.resolve(JSON.stringify({ data: 'YWJj', mime: 'video/mp4', range: 'bytes 4-6/7' }));
  expect((await fetching).status).toBe(410);
});
