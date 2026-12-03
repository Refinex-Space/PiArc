// Renderer media elements see opaque grants. Only Core connects to the remote origin.
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { IPC_CHANNELS, isSessionId, type ReplyMediaKind } from '../../shared/ipc.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { CoreRuntime } from './native/piarc-core.js';
import { projectRecord } from '../../shared/project-files.js';

const HOST = 'reply-media';
const WINDOW = 1024 * 1024;
interface Grant {
  owner: WebContents;
  id: string;
  source: string;
  kind: ReplyMediaKind;
  whole?: { mime: string; bytes: Uint8Array<ArrayBuffer> };
}
const grants = new Map<string, Grant>();
const watched = new WeakSet<WebContents>();
const active = new Set<Promise<void>>();
let waiting = 0;

export function registerReplyMedia(register: RegisterHandler): void {
  register(
    IPC_CHANNELS.replyMediaPreview,
    ({ sender, senderFrame }, [id, source, kind, release]) => {
      if (
        senderFrame !== sender.mainFrame ||
        !isSessionId(id) ||
        typeof source !== 'string' ||
        source.length > 8192 ||
        (kind !== 'image' && kind !== 'audio' && kind !== 'video')
      )
        throw new TypeError('Invalid reply media');
      const url = new URL(source);
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password)
        throw new TypeError('Invalid reply media origin');
      if (release !== undefined) {
        if (typeof release !== 'string') throw new TypeError('Invalid reply media grant');
        const g = grants.get(release);
        if (g?.owner !== sender || g.id !== id || g.kind !== kind || g.source !== source)
          throw new TypeError('Invalid reply media grant');
        grants.delete(release);
        return '';
      }
      if (
        grants.size >= 512 ||
        [...grants.values()].filter((g) => g.owner === sender).length >= 128
      )
        throw new Error('Too many reply previews');
      if (!watched.has(sender)) {
        watched.add(sender);
        const clear = () => {
          for (const [key, g] of grants) if (g.owner === sender) grants.delete(key);
        };
        sender.once('destroyed', clear);
        sender.on('render-process-gone', clear);
        sender.on('did-start-navigation', (event) => {
          if (event.isMainFrame && !event.isSameDocument) clear();
        });
      }
      const address = 'piarc-document://' + HOST + '/' + randomUUID();
      grants.set(address, { owner: sender, id, source, kind });
      return address;
    },
  );
}

function rangeOf(header: string | null): [number, number] | null | false {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d*)$/u.exec(header);
  if (!match) return false;
  const start = Number(match[1]),
    end = match[2] ? Number(match[2]) : Number.MAX_SAFE_INTEGER;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end
    ? [start, end]
    : false;
}

export async function replyMediaResponse(
  req: Request,
  core: Pick<CoreRuntime, 'replyMedia'>,
): Promise<Response> {
  const grant = grants.get(req.url);
  if (!grant || !['GET', 'HEAD'].includes(req.method)) return new Response(null, { status: 404 });
  const range = rangeOf(req.headers.get('Range'));
  if (range === false) return new Response(null, { status: 416 });
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "sandbox; default-src 'none'; frame-ancestors 'none'; form-action 'none'",
    'Accept-Ranges': 'bytes',
  });
  const complete = ({ mime, bytes }: NonNullable<Grant['whole']>) => {
    const start = range?.[0] ?? 0,
      end = Math.min(range?.[1] ?? bytes.length - 1, bytes.length - 1);
    if (start > end)
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': 'bytes */' + String(bytes.length) },
      });
    headers.set('Content-Type', mime);
    headers.set('Content-Length', String(end - start + 1));
    if (range)
      headers.set(
        'Content-Range',
        'bytes ' + String(start) + '-' + String(end) + '/' + String(bytes.length),
      );
    return new Response(req.method === 'HEAD' ? null : bytes.subarray(start, end + 1), {
      status: range ? 206 : 200,
      headers,
    });
  };
  if (grant.whole) return complete(grant.whole);
  if (waiting >= 96) return new Response(null, { status: 429 });
  waiting++;
  try {
    while (active.size >= 4) await Promise.race(active);
  } finally {
    waiting--;
  }
  const stale = () => req.signal.aborted || grants.get(req.url) !== grant;
  if (stale()) return new Response(null, { status: 410 });
  let done!: () => void;
  const slot = new Promise<void>((resolve) => {
    done = resolve;
  });
  active.add(slot);
  try {
    const bounded =
      range && grant.kind !== 'image'
        ? String(range[0]) + '-' + String(Math.min(range[1], range[0] + WINDOW - 1))
        : undefined;
    const value: unknown = JSON.parse(
      await core.replyMedia(grant.id, grant.source, grant.kind, bounded),
    );
    if (stale()) return new Response(null, { status: 410 });
    if (
      !projectRecord(value) ||
      typeof value.mime !== 'string' ||
      !value.mime.startsWith(grant.kind + '/') ||
      typeof value.data !== 'string'
    )
      return new Response(null, { status: 415 });
    const bytes = Uint8Array.from(Buffer.from(value.data, 'base64'));
    if (typeof value.range === 'string') {
      headers.set('Content-Type', value.mime);
      headers.set('Content-Length', String(bytes.length));
      headers.set('Content-Range', value.range);
      return new Response(req.method === 'HEAD' ? null : bytes, { status: 206, headers });
    }
    const whole = { mime: value.mime, bytes };
    const held = [...grants.values()].reduce((n, g) => n + (g.whole?.bytes.length ?? 0), 0);
    if (held + bytes.length <= 32 * WINDOW) grant.whole = whole;
    return complete(whole);
  } catch {
    // Media elements receive a decode/load error and retain the original source link.
    return new Response(null, { status: 502 });
  } finally {
    active.delete(slot);
    done();
  }
}
