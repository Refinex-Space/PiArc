// Classify only explicit file targets. A watch page or an article remains a web reference.
import type { ReplyMediaKind } from '../../../shared/ipc.js';
export type ReferenceKind = ReplyMediaKind | 'document' | 'web';
export function referenceKind(target: string | URL): ReferenceKind {
  const pathname =
    typeof target === 'string' ? (target.split(/[?#]/u, 1)[0] ?? '') : target.pathname;
  // MediaWiki file-description pages include the media filename in their article title.
  if (typeof target !== 'string' && /^\/wiki\/(?:File|Image)(?::|%3a)/iu.test(pathname))
    return 'web';
  const ext = /\.([a-z0-9]+)$/iu.exec(pathname)?.[1]?.toLowerCase();
  if (!ext) return 'web';
  if (/^(?:png|jpe?g|gif|webp|avif|bmp|svg)$/u.test(ext)) return 'image';
  if (/^(?:mp3|wav|ogg|oga|opus|flac|m4a|aac)$/u.test(ext)) return 'audio';
  if (/^(?:mp4|m4v|mov|webm|ogv)$/u.test(ext)) return 'video';
  if (/^(?:pdf|docx?|xlsx?|pptx?|md|rtf|odt|csv|epub)$/u.test(ext)) return 'document';
  return 'web';
}
export function lastSegment(path: string): string {
  const last = path.split('/').filter(Boolean).at(-1) ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
