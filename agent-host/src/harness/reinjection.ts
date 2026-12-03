// What a compaction gives back (architecture sections 6.6.4 and 6.15, T27, ADR-0043 rule 7):
// one `contextRestore` reminder message with memory, the approved plan, the task list, the
// instructions of invoked skills and recently used files, within the limits below. Tokens are
// counted with the usage estimate (tokens.ts).
import path from 'node:path';

import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { PlanRecord, TodoItem } from '@piarc/protocol';

import { isObject } from '../runtime/items.js';
import { resolveToolPath } from '../tools/paths.js';
import {
  cutNote,
  DELIVERY_REFERENCE,
  omittedFiles,
  planReference,
  RESTORE_INTRO,
  restoredFile,
  restoredPlan,
  restoredSkill,
  restoredTodos,
} from './prompts/notices.js';
import { restoredMemory } from './prompts/auto-memory.js';
import type { KeyedReminder, ReminderCategory } from './reminders.js';
import { estimateTokens, truncateToTokens } from './tokens.js';

/** Token limits of what a compaction gives back: each item and each kind in total. */
export const RESTORE_LIMITS = {
  memoryFile: 10_000,
  memoryTotal: 20_000,
  plan: 10_000,
  todos: 2_000,
  /** Recent lost dispatches to recheck against Core at compaction, newest first. */
  deliveries: 5,
  skill: 5_000,
  skillsTotal: 25_000,
  /** The most recently used files considered. */
  files: 5,
  file: 20_000,
  filesTotal: 50_000,
  /** Auto memory notes the session read or saved (T47): the most recent ones, together. */
  notes: 5,
  notesTotal: 10_000,
} as const;

/** Custom entry of an invoked skill (`{ name, content }`): T37's Skill tool writes it. */
export const SKILL_ENTRY = 'piarc.skillInvoked';

export interface InvokedSkill {
  readonly name: string;
  readonly content: string;
}

/** The skills invoked on the branch, most recent first, the latest invocation of each. */
export function invokedSkills(entries: readonly SessionEntry[]): InvokedSkill[] {
  const skills = new Map<string, InvokedSkill>();
  for (const entry of entries.toReversed()) {
    if (entry.type !== 'custom' || entry.customType !== SKILL_ENTRY || !isObject(entry.data)) {
      continue;
    }
    const { name, content } = entry.data;
    if (typeof name !== 'string' || typeof content !== 'string' || skills.has(name)) continue;
    skills.set(name, { name, content });
  }
  return [...skills.values()];
}

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit']);

/** The files the branch's Read, Write and Edit calls used, most recent first, each once (as
 * the model wrote it; `cwd` decides what counts as the same file). */
export function recentFiles(
  entries: readonly SessionEntry[],
  canonical: (tool: string) => string,
  cwd: string,
): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries.toReversed()) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    for (const part of entry.message.content.toReversed()) {
      if (part.type !== 'toolCall' || !FILE_TOOLS.has(canonical(part.name))) continue;
      const target = part.arguments.path;
      if (typeof target !== 'string' || target.length === 0) continue;
      const resolved = path.normalize(resolveToolPath(target, cwd));
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      files.push(target);
    }
  }
  return files;
}

/** The auto memory notes the branch's `Memory` calls read or saved, most recent first, each
 * once (T47). */
export function recentNotes(
  entries: readonly SessionEntry[],
  canonical: (tool: string) => string,
): string[] {
  const notes: string[] = [];
  for (const entry of entries.toReversed()) {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    for (const part of entry.message.content.toReversed()) {
      if (part.type !== 'toolCall' || canonical(part.name) !== 'Memory') continue;
      const { action, name } = part.arguments;
      if ((action !== 'read' && action !== 'save') || typeof name !== 'string') continue;
      if (name.length > 0 && !notes.includes(name)) notes.push(name);
    }
  }
  return notes;
}

/** A file read for a restore: its text, too long for the limit, or not readable. */
export type RestoredRead =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tooLong' }
  | { readonly kind: 'unreadable' };

export interface RestoreSources {
  /** Memory sections from `SessionMemory.restore`, not yet limited. */
  readonly memory: readonly KeyedReminder[];
  readonly plan: PlanRecord | undefined;
  /** Recorded permission mode and latest failed call on this branch, when known. */
  readonly status?: string;
  readonly deliveries?: readonly string[];
  readonly todos: readonly TodoItem[];
  readonly skills: readonly InvokedSkill[];
  /** Recently used files, most recent first. */
  readonly files: readonly string[];
  /** A file's current text, at most `maxChars` UTF-16 code units of it. */
  readonly readFile: (file: string, maxChars: number) => Promise<RestoredRead>;
  /** Auto memory notes the branch read or saved, most recent first (T47). */
  readonly notes?: readonly string[];
  /** A note as Core reads it now, or undefined when it is gone or auto memory is off. */
  readonly readNote?: (name: string) => Promise<string | undefined>;
}

function section(
  key: string,
  source: string,
  text: string,
  category: ReminderCategory,
): KeyedReminder {
  return { key, type: 'contextRestore', source, text, category };
}

/** Read candidates through Core before committing the budget. An unreadable source has no
 * body or restore reference. The final selection and append have no asynchronous boundary. */
export async function readRestoreSources(sources: RestoreSources, available: number) {
  const notes: KeyedReminder[] = [];
  for (const name of (sources.notes ?? []).slice(0, RESTORE_LIMITS.notes)) {
    const text = await sources.readNote?.(name);
    if (text !== undefined)
      notes.push(section(`restore:note:${name}`, name, restoredMemory(text), 'memory'));
  }
  const files: { path: string; section?: KeyedReminder }[] = [];
  for (const path of sources.files.slice(0, RESTORE_LIMITS.files)) {
    const maxChars = Math.max(
      0,
      Math.min(available, RESTORE_LIMITS.file) * 4 - restoredFile(path, '').length,
    );
    const read = await sources.readFile(path, maxChars);
    if (read.kind === 'unreadable') continue;
    const text = read.kind === 'text' ? restoredFile(path, read.text) : undefined;
    files.push(
      text === undefined || estimateTokens(text) > RESTORE_LIMITS.file
        ? { path }
        : { path, section: section(`restore:file:${path}`, path, text, 'conversation') },
    );
  }
  return { ...sources, notes, files };
}

type RestoreContent = Awaited<ReturnType<typeof readRestoreSources>>;

const TOTAL = {
  status: Infinity,
  memory: RESTORE_LIMITS.memoryTotal,
  plan: RESTORE_LIMITS.plan,
  todos: RESTORE_LIMITS.todos,
  skills: RESTORE_LIMITS.skillsTotal,
  notes: RESTORE_LIMITS.notesTotal,
  files: RESTORE_LIMITS.filesTotal,
};

interface Slot {
  item: KeyedReminder;
  group: keyof typeof TOTAL;
  ceiling: number;
  reference: string;
  text: string;
}

/** The message marker and any waiting reminders were charged by the caller. Each section
 * adds its own blank line. Rounding a section and its separator up separately is conservative
 * across the usage tracker's categories. A replacement spends only the difference. */
class RestoreBudget {
  left: number;
  readonly spent = { status: 0, memory: 0, plan: 0, todos: 0, skills: 0, notes: 0, files: 0 };
  constructor(tokens: number) {
    this.left = tokens;
  }

  room(slot: Slot): number {
    const previous = estimateTokens(slot.text);
    return Math.min(
      slot.ceiling,
      TOTAL[slot.group] - this.spent[slot.group] + previous,
      this.left + previous - (slot.text ? 0 : 1),
    );
  }

  set(slot: Slot, text: string): boolean {
    if (text && estimateTokens(text) > this.room(slot)) return false;
    const change = estimateTokens(text) - estimateTokens(slot.text);
    this.left -= change + Number(Boolean(text)) - Number(Boolean(slot.text));
    this.spent[slot.group] += change;
    slot.text = text;
    return true;
  }

  expand(slot: Slot, text = slot.item.text, ceiling = Infinity): void {
    const cut = truncateToTokens(text, Math.min(ceiling, this.room(slot)), cutNote).text;
    if (cut.length > slot.text.length && cut.startsWith(slot.reference)) this.set(slot, cut);
  }
}

function slot(
  item: KeyedReminder,
  group: keyof typeof TOTAL,
  ceiling = TOTAL[group],
  reference = '',
): Slot {
  return { item, group, ceiling, reference, text: '' };
}

/** Resolve short references first, then spend spare space on current state and actual
 * content. Allocation order and display order are independent. */
export function restoreSections(
  sources: RestoreContent,
  available: number,
  queued: ReadonlySet<string> = new Set(),
): KeyedReminder[] {
  if (available <= 0) return [];
  const budget = new RestoreBudget(available);
  const status = sources.status ?? '';
  const intro = slot(
    section(
      'restore:intro',
      'compaction',
      status ? `${RESTORE_INTRO}\n${status}` : RESTORE_INTRO,
      'conversation',
    ),
    'status',
  );
  const memory = sources.memory
    .filter((m) => !queued.has(m.key))
    .map((m) => slot(m, 'memory', RESTORE_LIMITS.memoryFile, `Source: ${m.source}`));
  const plan =
    sources.plan &&
    slot(
      section(
        'restore:plan',
        'plan',
        restoredPlan(sources.plan.plan, sources.plan.mode),
        'conversation',
      ),
      'plan',
      RESTORE_LIMITS.plan,
      planReference(sources.plan.entryId),
    );
  const todos =
    sources.todos.length > 0
      ? slot(
          section('restore:todos', 'TodoWrite', restoredTodos(sources.todos), 'conversation'),
          'todos',
        )
      : undefined;
  const skills = sources.skills.map((skill) =>
    slot(
      section(
        `restore:skill:${skill.name}`,
        skill.name,
        restoredSkill(skill.name, skill.content),
        'skills',
      ),
      'skills',
      RESTORE_LIMITS.skill,
      `Skill: ${skill.name}`,
    ),
  );
  const notes = sources.notes.map((note) =>
    slot(note, 'notes', RESTORE_LIMITS.notesTotal, `Auto memory note: ${note.source}`),
  );
  const omitted = slot(section('restore:omitted', 'files', '', 'conversation'), 'files');
  const deliveries = (sources.deliveries ?? []).map((text, i) =>
    slot(
      section(`restore:delivery:${String(i)}`, 'policy/recover', text, 'conversation'),
      'status',
    ),
  );
  const deliveryReference = slot(
    section('restore:deliveries', 'policy/recover', DELIVERY_REFERENCE, 'conversation'),
    'status',
  );

  budget.set(intro, status);
  if (deliveries.length) budget.set(deliveryReference, DELIVERY_REFERENCE);
  // A short excerpt per critical source prevents a single long plan or rule from taking
  // the other sources' room. Full material below still uses the ADR's original ceilings.
  const excerpt = 96;
  if (plan) budget.set(plan, plan.reference);
  let openTodos: string | undefined;
  if (todos) {
    const open = sources.todos.filter((t) => t.status !== 'completed');
    if (open.length) openTodos = restoredTodos(open);
    budget.expand(todos, openTodos, 32);
  }
  for (const entry of memory) {
    budget.set(
      entry,
      entry.item.text.length < entry.reference.length ? entry.item.text : entry.reference,
    );
  }
  if (plan && sources.plan) budget.expand(plan, `${plan.reference}\n${sources.plan.plan}`, excerpt);
  if (todos) budget.expand(todos, openTodos, excerpt);
  for (const delivery of deliveries) budget.set(delivery, delivery.item.text);
  if (deliveries.every((delivery) => delivery.text)) budget.set(deliveryReference, '');
  for (const entry of memory) {
    if (estimateTokens(entry.item.text) <= excerpt) budget.set(entry, entry.item.text);
    else if (entry.text)
      budget.expand(
        entry,
        entry.item.text.startsWith(entry.reference)
          ? entry.item.text
          : `${entry.reference}\n${entry.item.text}`,
        excerpt,
      );
  }

  // Keep authorized paths available for a later Read even when no complete file fits.
  let paths: string[] = [];
  for (const file of sources.files) {
    const candidate = [...paths, file.path];
    if (budget.set(omitted, omittedFiles(candidate))) paths = candidate;
  }
  for (const entry of [...skills, ...notes]) budget.set(entry, entry.reference);

  budget.set(intro, intro.item.text);
  if (plan && sources.plan && !budget.set(plan, plan.item.text))
    budget.expand(plan, `${plan.reference}\n${sources.plan.plan}`);
  if (todos) {
    // Preserve the original order whenever it fits, otherwise give open items the space.
    if (!budget.set(todos, todos.item.text)) budget.expand(todos, openTodos);
  }
  for (const entry of [...memory, ...skills, ...notes]) {
    if (budget.set(entry, entry.item.text)) continue;
    const ref = entry.reference;
    if (estimateTokens(ref) < budget.room(entry))
      budget.expand(
        entry,
        entry.item.text.startsWith(ref) ? entry.item.text : `${ref}\n${entry.item.text}`,
      );
  }

  const files: Slot[] = [];
  for (const file of sources.files) {
    if (!file.section) continue;
    const entry = slot(file.section, 'files', RESTORE_LIMITS.file);
    const previous = omitted.text;
    const remaining = paths.filter((path) => path !== file.path);
    budget.set(omitted, remaining.length ? omittedFiles(remaining) : '');
    if (budget.set(entry, entry.item.text)) {
      files.push(entry);
      paths = remaining;
    } else budget.set(omitted, previous);
  }
  return [
    intro,
    deliveryReference,
    ...deliveries,
    ...memory,
    plan,
    todos,
    ...skills,
    ...notes,
    ...files,
    omitted,
  ].flatMap((s) => (s?.text ? [{ ...s.item, text: s.text }] : []));
}
