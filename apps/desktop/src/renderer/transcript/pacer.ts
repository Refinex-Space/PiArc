import { STREAMING } from './constants.js';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Rate for a newly arrived target. Keep it until the next delta so a burst drains on time. */
export function revealRate(backlog: number): number {
  const windowMs = Math.min(
    STREAMING.burstWindowMs,
    Math.max(STREAMING.shortWindowMs, (backlog * 1000) / STREAMING.charsPerSecond),
  );
  return Math.max(STREAMING.minCharsPerSecond, (backlog * 1000) / windowMs);
}

/** The number of characters of `text` to show, given `visible` shown before this frame. */
export function revealLength(
  text: string,
  visible: number,
  dtMs: number,
  charsPerSecond = revealRate(text.length - visible),
): number {
  const target = text.length;
  if (visible >= target) {
    return target;
  }
  const elapsed = Math.min(STREAMING.maxFrameMs, Math.max(0, dtMs));
  let next = Math.min(target, visible + Math.max(1, Math.ceil((charsPerSecond * elapsed) / 1000)));
  // Never split a surrogate pair: a lone high surrogate renders as a replacement character.
  if (next < target && isHighSurrogate(text.charCodeAt(next - 1))) {
    next += 1;
  }
  return next;
}
