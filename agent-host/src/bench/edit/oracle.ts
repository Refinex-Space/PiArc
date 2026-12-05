// The offline half of the edit benchmark: for every task, the payload a careful model would send
// in each format (derived from the line diff between the file and the expected file), and the
// same payload with the mistakes models make. Running them through the real tools shows what each
// format costs to write and what it does with a mistake: apply it correctly, refuse it (the file
// unchanged, with a message), or apply something else, with or without a warning.
import type { EditFormat } from '@piarc/protocol';

import { tagOf } from '../../tools/anchors.js';

/** One changed region: old lines `start..start+removed` (0-based) become `added`. */
export interface Hunk {
  readonly start: number;
  readonly removed: number;
  readonly added: readonly string[];
}

/** The lines of a text as `Read` counts them (no empty rest after a final break). */
export function linesOf(text: string): string[] {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** The line diff from `a` to `b` (longest common subsequence), as hunks in order. */
export function diffLines(a: readonly string[], b: readonly string[]): Hunk[] {
  const n = a.length;
  const m = b.length;
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = table[i] ?? [];
    const next = table[i + 1] ?? [];
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: { start: number; removed: number; added: string[] } | undefined;
  const flush = (): void => {
    if (open !== undefined) hunks.push(open);
    open = undefined;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (j < m && (i === n || (table[i]?.[j + 1] ?? 0) >= (table[i + 1]?.[j] ?? 0))) {
      open ??= { start: i, removed: 0, added: [] };
      open.added.push(b[j] ?? '');
      j += 1;
    } else {
      open ??= { start: i, removed: 0, added: [] };
      open.removed += 1;
      i += 1;
    }
  }
  flush();
  return hunks;
}

function occurrences(haystack: string, needle: string): number {
  if (needle === '') return Number.POSITIVE_INFINITY;
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    count += 1;
  }
  return count;
}

/** The replacement-format edit of a hunk: the changed lines widened until they are unique. */
function replaceEdit(lines: readonly string[], text: string, hunk: Hunk, minimal: boolean) {
  let first = hunk.start;
  let last = hunk.start + hunk.removed;
  if (hunk.removed === 0) {
    // An insertion anchors on the line above it (or below at the top).
    if (first > 0) first -= 1;
    else last += 1;
  }
  const join = (from: number, to: number): string => lines.slice(from, to).join('\n');
  for (let grow = 0; !minimal && grow < lines.length; grow += 1) {
    if (occurrences(text, join(first, last)) === 1) break;
    if (grow % 2 === 0 && first > 0) first -= 1;
    else if (last < lines.length) last += 1;
    else if (first > 0) first -= 1;
  }
  // A passage that starts or ends with a blank line would leave that line's break behind:
  // careful models widen it to the neighbouring line with text.
  while (first > 0 && (lines[first] ?? '') === '') first -= 1;
  while (last < lines.length && (lines[last - 1] ?? '') === '') last += 1;
  const before = lines.slice(first, hunk.start);
  const after = lines.slice(hunk.start + hunk.removed, last);
  return {
    oldText: join(first, last),
    newText: [...before, ...hunk.added, ...after].join('\n'),
  };
}

function anchor(lines: readonly string[], index: number): string {
  return `${String(index + 1)}:${tagOf(lines[index] ?? '')}`;
}

/** The `text` of new lines: one final line break is ignored, so a last blank line needs two. */
function body(added: readonly string[]): string {
  return added.join('\n') + (added.length > 0 && added[added.length - 1] === '' ? '\n' : '');
}

/** The line-anchor edit of a hunk. */
function anchoredEdit(lines: readonly string[], hunk: Hunk): Record<string, string> {
  if (hunk.removed === 0) {
    return hunk.start === 0
      ? { op: 'insert_after', start: '0', text: body(hunk.added) }
      : { op: 'insert_after', start: anchor(lines, hunk.start - 1), text: body(hunk.added) };
  }
  const range = {
    start: anchor(lines, hunk.start),
    ...(hunk.removed > 1 ? { end: anchor(lines, hunk.start + hunk.removed - 1) } : {}),
  };
  return hunk.added.length === 0
    ? { op: 'delete', ...range }
    : { op: 'replace', ...range, text: body(hunk.added) };
}

/** The patch-format hunk, with `context` unchanged lines on each side, widened until unique. */
function patchHunk(lines: readonly string[], hunk: Hunk, context: number): string {
  const text = lines.join('\n');
  let k = context;
  for (; k < 8 && context > 0; k += 1) {
    const from = Math.max(0, hunk.start - k);
    const to = Math.min(lines.length, hunk.start + hunk.removed + k);
    if (occurrences(text, lines.slice(from, to).join('\n')) === 1) break;
  }
  const from = Math.max(0, hunk.start - k);
  const to = Math.min(lines.length, hunk.start + hunk.removed + k);
  const out = ['@@'];
  for (let i = from; i < hunk.start; i += 1) out.push(` ${lines[i] ?? ''}`);
  for (let i = hunk.start; i < hunk.start + hunk.removed; i += 1) out.push(`-${lines[i] ?? ''}`);
  for (const added of hunk.added) out.push(`+${added}`);
  for (let i = hunk.start + hunk.removed; i < to; i += 1) out.push(` ${lines[i] ?? ''}`);
  return out.join('\n');
}

/** Hunks closer than twice the context joined, the unchanged lines between them included. */
function merged(lines: readonly string[], hunks: readonly Hunk[], context: number): Hunk[] {
  const out: Hunk[] = [];
  for (const hunk of hunks) {
    const last = out[out.length - 1];
    if (last !== undefined && hunk.start - (last.start + last.removed) <= 2 * context) {
      const between = lines.slice(last.start + last.removed, hunk.start);
      out[out.length - 1] = {
        start: last.start,
        removed: hunk.start + hunk.removed - last.start,
        added: [...last.added, ...between, ...hunk.added],
      };
    } else {
      out.push(hunk);
    }
  }
  return out;
}

/** What a careful model sends for `hunks` in `format`: one call with every change. */
export function oracle(
  format: EditFormat,
  path: string,
  text: string,
  hunks: readonly Hunk[],
  options: { minimal?: boolean } = {},
): Record<string, unknown> {
  const lines = linesOf(text);
  const minimal = options.minimal === true;
  switch (format) {
    case 'replace':
      return {
        path,
        edits: hunks.map((h) => replaceEdit(lines, text.replaceAll('\r\n', '\n'), h, minimal)),
      };
    case 'anchored':
      return { path, edits: hunks.map((h) => anchoredEdit(lines, h)) };
    case 'patch': {
      const context = minimal ? 0 : 2;
      return {
        path,
        patch: `${merged(lines, hunks, context)
          .map((h) => patchHunk(lines, h, context))
          .join('\n')}\n`,
      };
    }
  }
}

/** A mistake models make, applied to a careful payload; undefined when it does not apply to
 * the format. */
export type Perturbation = (
  format: EditFormat,
  payload: Record<string, unknown>,
) => Record<string, unknown> | undefined;

/** A string member of a payload, or the empty string. */
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

const mapEdits = (
  payload: Record<string, unknown>,
  map: (edit: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> => ({
  ...payload,
  edits: (Array.isArray(payload.edits) ? payload.edits : []).map((e: unknown) =>
    typeof e === 'object' && e !== null ? map(e as Record<string, unknown>) : e,
  ),
});

const mapPatchLines = (
  payload: Record<string, unknown>,
  map: (line: string) => string,
): Record<string, unknown> => ({
  ...payload,
  patch: str(payload.patch)
    .split('\n')
    .map((l) => (l.startsWith(' ') || l.startsWith('-') ? `${l.slice(0, 1)}${map(l.slice(1))}` : l))
    .join('\n'),
});

const curly = (s: string): string => s.replace(/'([^']*)'/g, '‘$1’').replace(/"([^"]*)"/g, '“$1”');
const loseIndent = (s: string): string =>
  s.replace(/^(\t+| {2,})/, (m) =>
    m.startsWith('\t') ? '  '.repeat(m.length) : '\t'.repeat(Math.max(1, Math.floor(m.length / 4))),
  );

/** The mistakes the benchmark replays, by name. */
export const PERTURBATIONS: Record<string, Perturbation> = {
  // Trailing spaces dropped and indentation retyped in the lines the format copies.
  whitespace: (format, payload) => {
    if (format === 'replace')
      return mapEdits(payload, (e) => ({
        ...e,
        oldText: str(e.oldText)
          .split('\n')
          .map((l) => loseIndent(l.trimEnd()))
          .join('\n'),
      }));
    if (format === 'patch') return mapPatchLines(payload, (l) => loseIndent(l.trimEnd()));
    return undefined;
  },
  // Straight quotes typed as typographic ones in the copied lines.
  quotes: (format, payload) => {
    if (format === 'replace')
      return mapEdits(payload, (e) => ({ ...e, oldText: curly(str(e.oldText)) }));
    if (format === 'patch') return mapPatchLines(payload, curly);
    return undefined;
  },
  // Read's line prefixes copied into the new text.
  copiedPrefixes: (format, payload) => {
    const numbered = (text: string, at: number) =>
      text
        .split('\n')
        .map((l, i) => `${String(at + i).padStart(6)}\t${l}`)
        .join('\n');
    if (format === 'replace')
      return mapEdits(payload, (e) => ({ ...e, newText: numbered(str(e.newText), 10) }));
    if (format === 'anchored')
      return mapEdits(payload, (e) => {
        if (e.text === undefined) return e;
        // The prefixes go on the lines the text stands for (one final break is not a line).
        const raw = str(e.text);
        const trail = raw.endsWith('\n');
        const lines = (trail ? raw.slice(0, -1) : raw).split('\n');
        const text = lines.map((l, i) => `${String(10 + i)}:${tagOf(l)}\t${l}`).join('\n');
        return { ...e, text: trail ? `${text}\n` : text };
      });
    return {
      ...payload,
      patch: str(payload.patch)
        .split('\n')
        .map((l, i) => (l.startsWith('+') ? `+${String(10 + i).padStart(6)}\t${l.slice(1)}` : l))
        .join('\n'),
    };
  },
  // A line number one too high with the tag of the line meant (a miscount).
  shiftedNumber: (format, payload) =>
    format !== 'anchored'
      ? undefined
      : mapEdits(payload, (e) => {
          const bump = (a: unknown) => str(a).replace(/^(\d+)(?=:)/, (n) => String(Number(n) + 1));
          return {
            ...e,
            start: bump(e.start),
            ...(e.end === undefined ? {} : { end: bump(e.end) }),
          };
        }),
  // A range one line short at the end: the last replaced line stays and the text repeats it.
  shortRange: (format, payload) =>
    format !== 'anchored'
      ? undefined
      : mapEdits(payload, (e) => {
          if (e.op !== 'replace' || e.end === undefined) return e;
          const [startN] = str(e.start).split(':');
          const [endN] = str(e.end).split(':');
          if (Number(endN) - 1 <= Number(startN)) return e;
          return { ...e, end: undefined, start: e.start };
        }),
};
