// Generated originals are opened once per grant and streamed from that handle for every Range.
import { BrowserWindow, dialog, session, type WebContents } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { IPC_CHANNELS, isSessionId } from '../../shared/ipc.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { CoreRuntime } from './native/piarc-core.js';
import type { Translator } from '../../shared/i18n/index.js';

const host = 'generated-media';
const grants = new Map<
  string,
  {
    owner: WebContents;
    file: FileHandle;
    mime: string;
    size: number;
    created: number;
    expiry: ReturnType<typeof setTimeout>;
  }
>();
const owners = new WeakSet<WebContents>();
const ext: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};
function release(url: string) {
  const item = grants.get(url);
  grants.delete(url);
  if (item) clearTimeout(item.expiry);
  if (item)
    void item.file.close().catch((e: unknown) => {
      console.error('[media] closing preview failed', e);
    });
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
export function mediaRange(value: string | null, size: number): [number, number] | undefined {
  if (!Number.isSafeInteger(size) || size < 1) return undefined;
  if (!value) return [0, size - 1];
  const m = /^bytes=(\d*)-(\d*)$/u.exec(value);
  if (!m || (!m[1] && !m[2])) return undefined;
  if ([m[1], m[2]].some((n) => n && !Number.isSafeInteger(Number(n)))) return undefined;
  const a = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const b = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && a <= b && a < size
    ? [a, b]
    : undefined;
}

export function generatedMediaResponse(req: Request): Response {
  const g = grants.get(req.url);
  if (!g || g.owner.isDestroyed() || !['GET', 'HEAD'].includes(req.method))
    return new Response(null, { status: 404 });
  const range = req.headers.get('Range');
  const part = mediaRange(range, g.size);
  if (!part)
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': 'bytes */' + String(g.size) },
    });
  const [start, end] = part;
  const headers = new Headers({
    'Content-Type': g.mime,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "sandbox; default-src 'none'",
  });
  if (range)
    headers.set('Content-Range', `bytes ${String(start)}-${String(end)}/${String(g.size)}`);
  const stream =
    req.method === 'HEAD'
      ? null
      : (Readable.toWeb(
          g.file.createReadStream({ start, end, autoClose: false, signal: req.signal }),
        ) as ReadableStream<Uint8Array>);
  return new Response(stream, { status: range ? 206 : 200, headers });
}

export function registerMediaGeneration(
  register: RegisterHandler,
  core: Pick<CoreRuntime, 'mediaAdmin'>,
  data: string,
  t: () => Translator,
  workbench: (id: number) => boolean,
  recent: (id: number) => boolean,
) {
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['piarc-document://generated-media/*'] },
    (d, done) => {
      done({
        cancel: grants.get(d.url)?.owner.id !== d.webContentsId || d.webContentsId === undefined,
      });
    },
  );
  register(IPC_CHANNELS.mediaAdmin, async (event, args) => {
    const owner = event.sender;
    if (
      owner.mainFrame !== event.senderFrame ||
      !workbench(owner.id) ||
      args.length !== 1 ||
      !record(args[0])
    )
      throw new TypeError('Invalid media sender');
    const cmd = args[0];
    if (cmd.op === 'settings') return core.mediaAdmin('{"op":"settings"}');
    if (cmd.op === 'routing') {
      if (
        !recent(owner.id) ||
        typeof cmd.selection !== 'string' ||
        cmd.selection.length > 120 ||
        (cmd.provider !== undefined &&
          (typeof cmd.provider !== 'string' || cmd.provider.length > 96)) ||
        (cmd.endpoint !== undefined &&
          (typeof cmd.endpoint !== 'string' || cmd.endpoint.length > 2048)) ||
        (cmd.models !== undefined &&
          (!record(cmd.models) ||
            typeof cmd.models.image !== 'string' ||
            typeof cmd.models.video !== 'string' ||
            cmd.models.image.length > 160 ||
            cmd.models.video.length > 160 ||
            (cmd.models.speech !== undefined &&
              (typeof cmd.models.speech !== 'string' || cmd.models.speech.length > 160)) ||
            typeof cmd.models.editImage !== 'boolean' ||
            typeof cmd.models.firstFrame !== 'boolean'))
      ) {
        throw new TypeError('Invalid media routing settings');
      }
      return core.mediaAdmin(
        JSON.stringify({
          op: 'routing',
          selection: cmd.selection,
          provider: cmd.provider,
          endpoint: cmd.endpoint,
          models: cmd.models,
        }),
      );
    }
    if (cmd.op === 'configure') {
      if (
        !recent(owner.id) ||
        !Number.isSafeInteger(cmd.dailyCredits) ||
        typeof cmd.dailyCredits !== 'number' ||
        cmd.dailyCredits < 0 ||
        cmd.dailyCredits > 100000 ||
        (cmd.key !== undefined && (typeof cmd.key !== 'string' || cmd.key.length > 512))
      )
        throw new TypeError('Invalid media settings');
      return core.mediaAdmin(
        JSON.stringify({ op: 'configure', dailyCredits: cmd.dailyCredits, key: cmd.key }),
      );
    }
    if (cmd.op === 'save' || cmd.op === 'release') {
      const url = cmd.url;
      const grant = typeof url === 'string' ? grants.get(url) : undefined;
      if (grant?.owner !== owner || typeof url !== 'string')
        throw new TypeError('Invalid media grant');
      if (cmd.op === 'release') {
        release(url);
        return '';
      }
      const win = BrowserWindow.fromWebContents(owner);
      if (!win || !recent(owner.id)) throw new Error('Saving media requires a user action');
      const choice = await dialog.showSaveDialog(win, {
        title: t().t('media.save'),
        defaultPath: 'PiArc-' + grant.created.toString() + '.' + (ext[grant.mime] ?? 'bin'),
      });
      if (choice.canceled || !choice.filePath) return '';
      if (grants.get(url) !== grant) throw new Error('Media grant expired');
      const staging = path.join(path.dirname(choice.filePath), '.piarc-media-' + randomUUID());
      const out = await open(staging, 'wx', 0o600);
      try {
        await pipeline(
          grant.file.createReadStream({ start: 0, end: grant.size - 1, autoClose: false }),
          out.createWriteStream(),
        );
        await rename(staging, choice.filePath);
      } finally {
        await out.close();
        await rm(staging, { force: true });
      }
      return '';
    }
    const { sessionId, turn, call } = cmd;
    if (
      !isSessionId(sessionId) ||
      typeof turn !== 'string' ||
      !turn ||
      turn.length > 256 ||
      typeof call !== 'string' ||
      !call ||
      call.length > 512 ||
      !['acquire', 'detail', 'retry', 'cancel'].includes(String(cmd.op))
    )
      throw new TypeError('Invalid media reference');
    if ((cmd.op === 'retry' || cmd.op === 'cancel') && !recent(owner.id))
      throw new Error('Media control requires user input');
    const raw = await core.mediaAdmin(
      JSON.stringify({ op: cmd.op === 'acquire' ? 'detail' : cmd.op, sessionId, turn, call }),
    );
    if (cmd.op !== 'acquire') return raw;
    const view: unknown = JSON.parse(raw);
    if (!record(view) || view.phase !== 'completed' || !record(view.artifact))
      throw new Error('Media is not ready');
    const { mime, hash, bytes } = view.artifact;
    if (
      typeof hash !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(hash) ||
      typeof mime !== 'string' ||
      !Object.hasOwn(ext, mime) ||
      typeof bytes !== 'number' ||
      bytes <= 0 ||
      bytes > 128 * 1024 * 1024
    )
      throw new Error('Invalid media artifact');
    if (grants.size >= 128) throw new Error('Too many media previews');
    const name = path.join(data, 'sessions', sessionId, 'media', hash);
    if (
      (await realpath(name)) !==
      path.join(await realpath(data), 'sessions', sessionId, 'media', hash)
    )
      throw new Error('Invalid media location');
    const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== bytes || owner.isDestroyed())
        throw new Error('Media artifact changed');
      const checksum = createHash('sha256');
      for await (const chunk of file.createReadStream({
        start: 0,
        end: bytes - 1,
        autoClose: false,
      })) {
        if (!(chunk instanceof Uint8Array)) throw new Error('Invalid original bytes');
        checksum.update(chunk);
      }
      if (checksum.digest('hex') !== hash || owner.isDestroyed())
        throw new Error('Media original failed its digest check');
      const url = 'piarc-document://' + host + '/' + randomUUID();
      const expiry = setTimeout(
        () => {
          release(url);
        },
        30 * 60 * 1000,
      );
      expiry.unref();
      grants.set(url, {
        expiry,
        owner,
        file,
        mime,
        size: bytes,
        created: typeof view.created === 'number' ? view.created : Date.now(),
      });
      if (!owners.has(owner)) {
        owners.add(owner);
        const clean = () => {
          for (const [key, item] of grants) if (item.owner === owner) release(key);
        };
        owner.once('destroyed', clean);
        owner.on('render-process-gone', clean);
        owner.on('did-start-navigation', (e) => {
          if (e.isMainFrame && !e.isSameDocument) clean();
        });
      }
      return url;
    } catch (e) {
      await file.close();
      throw e;
    }
  });
}
