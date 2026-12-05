// Line anchors for the `Edit` tool's line-anchor format (ADR-0146): `Read` shows every line as
// `<number>:<tag><TAB><text>`, and `Edit` names lines by those anchors (`"12:kq"`). The tag is two
// letters derived from the line's text, so Core can tell whether the line an anchor names still
// holds what the model saw. The function is Core's `piarc_edit::tag::tag_of`, byte for byte: both
// run `tests/edit/tag-vectors.json`.
//
// - Trailing ASCII spaces, tabs, carriage returns, vertical tabs and form feeds are ignored.
// - FNV-1a (32 bit) over the remaining UTF-8 bytes, folded (`h ^ h >>> 16`), modulo 676, gives
//   two letters `a`–`z`.
//
// Like the plain numbering (`line-numbers.ts`), this is a transform of the text stream Pi's read
// tool selects lines from; a line is emitted once it is complete (its tag needs all of it).

const TAG_SPACE = 676;
const encoder = new TextEncoder();

/** The tag of one line (its text without the line break). */
export function tagOf(line: string): string {
  let end = line.length;
  while (end > 0) {
    const c = line.charCodeAt(end - 1);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0d && c !== 0x0b && c !== 0x0c) break;
    end -= 1;
  }
  let hash = 0x811c9dc5;
  for (const byte of encoder.encode(line.slice(0, end))) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const folded = (hash ^ (hash >>> 16)) >>> 0;
  const value = folded % TAG_SPACE;
  return String.fromCharCode(97 + Math.floor(value / 26), 97 + (value % 26));
}

/** The prefix `Read` shows before line `n` with text `line`. */
export function anchorPrefix(n: number, line: string): string {
  return `${String(n)}:${tagOf(line)}\t`;
}

/** Anchors the lines of a text that arrives in pieces. */
export class LineAnchorer {
  #next = 1;
  #pending = '';
  #first = true;

  /** The complete lines of the next piece, anchored; the rest waits for its line break. */
  push(text: string): string {
    let piece = text;
    if (this.#first && piece.length > 0) {
      this.#first = false;
      if (piece.startsWith('﻿')) piece = piece.slice(1);
    }
    let buffer = this.#pending + piece;
    let out = '';
    for (let lineFeed = buffer.indexOf('\n'); lineFeed !== -1; lineFeed = buffer.indexOf('\n')) {
      const line = buffer.slice(0, lineFeed);
      out += anchorPrefix(this.#next, line.endsWith('\r') ? line.slice(0, -1) : line);
      out += buffer.slice(0, lineFeed + 1);
      this.#next += 1;
      buffer = buffer.slice(lineFeed + 1);
    }
    this.#pending = buffer;
    return out;
  }

  /** The last line when it has no line break. */
  finish(): string {
    const rest = this.#pending;
    this.#pending = '';
    return rest.length === 0 ? '' : anchorPrefix(this.#next, rest) + rest;
  }
}

/** `chunks` (UTF-8 text) with every line anchored. */
export async function* anchoredChunks(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const anchorer = new LineAnchorer();
  for await (const chunk of chunks) {
    const text = anchorer.push(decoder.decode(chunk, { stream: true }));
    if (text.length > 0) yield Buffer.from(text, 'utf8');
  }
  const rest = anchorer.push(decoder.decode()) + anchorer.finish();
  if (rest.length > 0) yield Buffer.from(rest, 'utf8');
}

/** A whole text with every line anchored. */
export function anchoredText(text: string): string {
  const anchorer = new LineAnchorer();
  return anchorer.push(text) + anchorer.finish();
}
