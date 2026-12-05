// The edit benchmark's tasks (`tests/edit-bench/`, ADR-0146): each names a source file, the
// instruction and the exact changes that define the expected file. Variants make the file's
// line breaks CRLF or drop its final line break, and change the expected text alike.
import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface Change {
  readonly find: string;
  readonly replace: string;
  /** Which occurrence (1-based); the only one when absent. */
  readonly nth?: number;
}

export interface TaskSpec {
  readonly id: string;
  readonly category: string;
  readonly file: string;
  readonly prompt: string;
  readonly variant?: { readonly crlf?: boolean; readonly noFinalNewline?: boolean };
  readonly changes: readonly Change[];
  /** Applied after the model's first Read: another program changed the file. */
  readonly external?: Change;
}

export interface Task extends TaskSpec {
  /** The file as the workspace starts with it. */
  readonly base: string;
  /** The file the task asks for. */
  readonly expected: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function change(value: unknown, where: string): Change {
  if (!isRecord(value) || typeof value.find !== 'string' || typeof value.replace !== 'string') {
    throw new Error(`${where}: a change needs find and replace`);
  }
  if (value.nth !== undefined && (typeof value.nth !== 'number' || value.nth < 1)) {
    throw new Error(`${where}: nth must be a positive number`);
  }
  return {
    find: value.find,
    replace: value.replace,
    ...(typeof value.nth === 'number' ? { nth: value.nth } : {}),
  };
}

function spec(value: unknown): TaskSpec {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.category !== 'string' ||
    typeof value.file !== 'string' ||
    typeof value.prompt !== 'string' ||
    !Array.isArray(value.changes)
  ) {
    throw new Error('edit bench: malformed task');
  }
  const id = value.id;
  const variant = isRecord(value.variant)
    ? { crlf: value.variant.crlf === true, noFinalNewline: value.variant.noFinalNewline === true }
    : undefined;
  return {
    id: value.id,
    category: value.category,
    file: value.file,
    prompt: value.prompt,
    ...(variant === undefined ? {} : { variant }),
    changes: value.changes.map((c, i) => change(c, `${id}.changes[${String(i)}]`)),
    ...(value.external === undefined ? {} : { external: change(value.external, id) }),
  };
}

/** `text` with `change` applied (its line breaks made CRLF for a CRLF file). */
export function applyChange(text: string, item: Change, crlf: boolean): string {
  const find = crlf ? item.find.replaceAll('\n', '\r\n') : item.find;
  const replace = crlf ? item.replace.replaceAll('\n', '\r\n') : item.replace;
  const at: number[] = [];
  for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + 1)) at.push(i);
  const index = item.nth === undefined ? (at.length === 1 ? at[0] : undefined) : at[item.nth - 1];
  if (index === undefined) {
    throw new Error(`change not found as specified (${String(at.length)} matches): ${find}`);
  }
  return text.slice(0, index) + replace + text.slice(index + find.length);
}

function withVariant(source: string, variant: TaskSpec['variant']): string {
  let text = source;
  if (variant?.noFinalNewline === true) text = text.replace(/\n$/, '');
  if (variant?.crlf === true) text = text.replaceAll('\n', '\r\n');
  return text;
}

/** The tasks of `root` (`tasks.json` and `sources/`), checked: every change applies. */
export function loadCorpus(root: string): Task[] {
  const parsed: unknown = JSON.parse(readFileSync(path.join(root, 'tasks.json'), 'utf8'));
  if (!isRecord(parsed) || !Array.isArray(parsed.tasks)) throw new Error('edit bench: no tasks');
  return parsed.tasks.map((value) => {
    const task = spec(value);
    const source = readFileSync(path.join(root, 'sources', `${task.file}.txt`), 'utf8');
    const base = withVariant(source, task.variant);
    const crlf = task.variant?.crlf === true;
    const expected = task.changes.reduce((text, c) => applyChange(text, c, crlf), base);
    if (task.external !== undefined) applyChange(base, task.external, crlf);
    return { ...task, base, expected };
  });
}
