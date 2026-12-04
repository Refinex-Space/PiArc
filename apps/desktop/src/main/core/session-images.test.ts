import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc.js';
import { Translator } from '../../shared/i18n/index.js';
import type { IpcHandler } from '../ipc/register.js';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

const {
  imageType,
  isBlobName,
  sessionImageResponse,
  registerSessionImageHandlers,
  holdSessionImage,
} = await import('./session-images.js');

describe('session images (ADR-0093)', () => {
  it('recognises PNG and JPEG by their bytes only', () => {
    expect(imageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe(
      'image/png',
    );
    expect(imageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(imageType(new TextEncoder().encode('<svg onload="x()">'))).toBeUndefined();
    expect(imageType(new Uint8Array())).toBeUndefined();
  });

  it('recognises GIF and WebP attachments by signature', () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(imageType(bytes('GIF87a'))).toBe('image/gif');
    expect(imageType(bytes('GIF89a'))).toBe('image/gif');
    expect(imageType(bytes('RIFF0000WEBP'))).toBe('image/webp');
    expect(imageType(bytes('RIFF0000WAVE'))).toBeUndefined();
  });

  it('accepts only SHA-256 blob names', () => {
    expect(isBlobName('a'.repeat(64))).toBe(true);
    expect(isBlobName('A'.repeat(64))).toBe(false);
    expect(isBlobName('../'.padEnd(64, 'a'))).toBe(false);
    expect(isBlobName('a'.repeat(63))).toBe(false);
    expect(isBlobName(42)).toBe(false);
  });

  it('serves nothing that was not granted, and leaves other previews alone', () => {
    const missing = sessionImageResponse(
      new Request('piarc-document://session-images/00000000-0000-0000-0000-000000000000'),
    );
    expect(missing?.status).toBe(404);
    expect(sessionImageResponse(new Request('piarc-document://markdown-images/x'))).toBeUndefined();
  });
});

it('retrieves an original only for the live attachment grant in its session and owner frame', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'piarc-attachment-actions-'));
  const session = 'image-test';
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const name = createHash('sha256').update(png).digest('hex') + '.png';
  const handlers = new Map<string, IpcHandler>();
  registerSessionImageHandlers(
    (channel, fn) => {
      handlers.set(channel, fn);
    },
    dir,
    () => new Translator('en'),
  );
  function event(): IpcMainInvokeEvent {
    const owner = Object.assign(new EventEmitter(), { mainFrame: {} }) as unknown as WebContents;
    return { sender: owner, senderFrame: owner.mainFrame } as IpcMainInvokeEvent;
  }
  const owner = event();
  const preview = handlers.get(IPC_CHANNELS.sessionImage),
    act = handlers.get(IPC_CHANNELS.sessionAttachmentAction);
  if (!preview || !act) throw new Error('Missing attachment handlers');
  try {
    const folder = path.join(dir, 'sessions', session, 'attachments');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, name), png);
    const grant = await preview(owner, [session, name]);
    const args = [session, grant, 'read', 'test.png'];
    expect(await act(owner, args)).toBe('data:image/png;base64,' + png.toString('base64'));
    await expect(act(event(), args)).rejects.toThrow('Invalid attachment grant');
    await expect(act({ ...owner, senderFrame: null }, args)).rejects.toThrow();
    await expect(act(owner, ['different', grant, 'read', 'test.png'])).rejects.toThrow();
    const screenshot = holdSessionImage(owner.sender, 'image/png', png);
    await expect(act(owner, [session, screenshot, 'read', 'test.png'])).rejects.toThrow();
    await preview(owner, [session, name, grant]);
    await expect(act(owner, args)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
