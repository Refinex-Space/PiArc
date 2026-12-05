// One benchmark run's workspace and its Read and Edit tools, behaving as PiArc's do for the
// model: the same descriptions and schemas, the same Read prefixes (`cat -n` numbers, or line
// anchors), Pi's edit for the replacement format and the Core engine (through the bridge) for
// line anchors and patches, the same result texts, and Core's freshness rules (read before
// edit; a file changed outside the session is refused, and for the engine's formats the shown
// lines count as read). Approvals, encodings and checkpoints are not part of the comparison.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createEditTool } from '@earendil-works/pi-coding-agent';
import type { EditExcerptLine, EditFormat, EditRejection, FsEditResult } from '@piarc/protocol';

import { anchoredText } from '../../tools/anchors.js';
import { engineText } from '../../tools/edit.js';
import { numberedText } from '../../tools/line-numbers.js';
import { replaceAll } from '../../tools/replace-all.js';
import type { EngineBridge } from './bridge.js';
import { applyChange, type Task } from './corpus.js';

/** Lines a Read shows at most when it names no limit (Pi's). */
const READ_LINES = 2000;

export interface ToolOutcome {
  readonly text: string;
  readonly isError: boolean;
  /** Why the engine refused an edit (line anchors, patches), or the freshness refusal. */
  readonly rejection?: EditRejection | 'fileNotRead' | 'invalid';
}

export interface WorkspaceStats {
  reads: number;
  edits: number;
  failedEdits: number;
  rejections: Record<string, number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class BenchWorkspace {
  readonly #file: string;
  /** The content this session last read or wrote; undefined before the first Read. */
  #seen: string | undefined;
  #lastRead: string | undefined;
  #externalDone = false;
  readonly stats: WorkspaceStats = { reads: 0, edits: 0, failedEdits: 0, rejections: {} };

  constructor(
    readonly dir: string,
    readonly task: Task,
    readonly format: EditFormat,
    readonly bridge: EngineBridge,
  ) {
    this.#file = path.join(dir, task.file);
  }

  setup(): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.#file, this.task.base);
  }

  /** The file's current text. */
  current(): string {
    return readFileSync(this.#file, 'utf8');
  }

  /** Whether the file is what the task asks for. */
  done(): boolean {
    return this.current() === this.task.expected;
  }

  #resolve(requested: unknown): string | undefined {
    if (typeof requested !== 'string') return undefined;
    const resolved = path.resolve(this.dir, requested);
    return resolved === this.#file ? resolved : undefined;
  }

  async read(args: Record<string, unknown>): Promise<ToolOutcome> {
    this.stats.reads += 1;
    const file = this.#resolve(args.path);
    if (file === undefined) return { text: `File not found: ${String(args.path)}`, isError: true };
    const text = this.current();
    const offset = typeof args.offset === 'number' ? Math.max(1, Math.floor(args.offset)) : 1;
    const limit = typeof args.limit === 'number' ? Math.max(1, Math.floor(args.limit)) : READ_LINES;
    const key = `${String(offset)}:${String(limit)}:${text}`;
    const repeated = this.#lastRead === key;
    this.#seen = text;
    this.#lastRead = key;
    await this.bridge.request({ cmd: 'forget', path: this.#file });
    // Another program edits the file right after the model first saw it.
    if (this.task.external !== undefined && !this.#externalDone) {
      this.#externalDone = true;
      writeFileSync(
        this.#file,
        applyChange(text, this.task.external, this.task.variant?.crlf === true),
      );
    }
    if (repeated) {
      return {
        text: `${String(args.path)} is unchanged since your last Read of it with the same range: that result still holds, so it is not repeated here.`,
        isError: false,
      };
    }
    const shown = this.format === 'anchored' ? anchoredText(text) : numberedText(text);
    const lines = shown.split('\n');
    const end = Math.min(lines.length, offset - 1 + limit);
    const selected = lines.slice(offset - 1, end).join('\n');
    const more =
      end < lines.length && lines.slice(end).some((l) => l !== '')
        ? `\n\n[Showing lines ${String(offset)}-${String(end)}. Use offset=${String(end + 1)} to continue.]`
        : '';
    return { text: selected + more, isError: false };
  }

  async edit(args: Record<string, unknown>): Promise<ToolOutcome> {
    this.stats.edits += 1;
    const outcome = await this.#edit(args);
    if (outcome.isError) {
      this.stats.failedEdits += 1;
      const kind = outcome.rejection ?? 'other';
      this.stats.rejections[kind] = (this.stats.rejections[kind] ?? 0) + 1;
    }
    return outcome;
  }

  async #edit(args: Record<string, unknown>): Promise<ToolOutcome> {
    const shownPath = String(args.path);
    const file = this.#resolve(args.path);
    if (file === undefined) return { text: `File not found: ${shownPath}`, isError: true };
    const current = this.current();
    if (this.#seen === undefined) {
      return {
        text: `${file} has not been read in this session. Read it with the Read tool first, then make the change. The file is unchanged.`,
        isError: true,
        rejection: 'fileNotRead',
      };
    }
    if (this.#seen !== current) return this.#changedOutside(args, file, shownPath, current);
    const outcome =
      this.format === 'replace'
        ? await this.#replace(args, file, shownPath)
        : await this.#engine(args, file, shownPath);
    if (!outcome.isError) this.#seen = this.current();
    return outcome;
  }

  async #changedOutside(
    args: Record<string, unknown>,
    file: string,
    shownPath: string,
    current: string,
  ): Promise<ToolOutcome> {
    if (this.format === 'replace') {
      return {
        text: `${file} has changed since this session last read it (another program or session modified it). Read it again with the Read tool, then make the change against its current content. The file is unchanged.`,
        isError: true,
        rejection: 'fileModified',
      };
    }
    const probe = await this.bridge.request({ cmd: 'probe', path: file, input: args });
    const excerpt = excerptOf(probe.excerpt);
    // Core records the shown lines as a read: the next edit is checked against them.
    if (excerpt.length > 0) this.#seen = current;
    const note =
      probe.fits === true ? ' The edit still fits these lines: sending it again applies it.' : '';
    const message =
      excerpt.length > 0
        ? `Edit not applied: ${file} changed since this session last read or wrote it (another program or session modified it), so nothing was changed. Its current lines around the edit follow and now count as read; build the edit on them, or Read the file again.${note}`
        : `Edit not applied: ${file} changed since this session last read or wrote it (another program or session modified it), so nothing was changed. Read it again, then make the edit against its current content.`;
    const result: FsEditResult = {
      path: file,
      applied: false,
      message,
      rejection: 'fileModified',
      excerpt,
    };
    return {
      text: engineText(result, shownPath, this.format === 'anchored' ? 'anchored' : 'patch'),
      isError: true,
      rejection: 'fileModified',
    };
  }

  async #replace(
    args: Record<string, unknown>,
    file: string,
    shownPath: string,
  ): Promise<ToolOutcome> {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const pairs = edits.filter(isRecord).map((e) => ({
      oldText: typeof e.oldText === 'string' ? e.oldText : '',
      newText: typeof e.newText === 'string' ? e.newText : '',
    }));
    try {
      if (args.replaceAll === true) {
        const { text, count } = replaceAll(this.current(), pairs, shownPath);
        writeFileSync(file, text);
        return { text: `Replaced ${String(count)} occurrence(s) in ${shownPath}.`, isError: false };
      }
      const pi = createEditTool(this.dir);
      const result = await pi.execute('bench', { path: file, edits: pairs });
      const text = result.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
        .replaceAll(file, shownPath);
      return { text, isError: false };
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      message = message.replaceAll(file, shownPath);
      if (/^Found \d+ occurrences\b/.test(message)) {
        message += ' To change every occurrence, call Edit again with replaceAll: true.';
      }
      return { text: message, isError: true, rejection: 'invalid' };
    }
  }

  async #engine(
    args: Record<string, unknown>,
    file: string,
    shownPath: string,
  ): Promise<ToolOutcome> {
    const answer = await this.bridge.request({ cmd: 'apply', path: file, input: args });
    if (typeof answer.error === 'string') return { text: answer.error, isError: true };
    const rejection = typeof answer.rejection === 'string' ? answer.rejection : undefined;
    const result: FsEditResult = {
      path: file,
      applied: answer.applied === true,
      message: typeof answer.message === 'string' ? answer.message : '',
      ...(rejection === undefined ? {} : { rejection: rejection as EditRejection }),
      excerpt: excerptOf(answer.excerpt),
      warnings: Array.isArray(answer.warnings)
        ? answer.warnings.filter((w): w is string => typeof w === 'string')
        : [],
    };
    return {
      text: engineText(result, shownPath, this.format === 'anchored' ? 'anchored' : 'patch'),
      isError: !result.applied,
      ...(result.rejection == null ? {} : { rejection: result.rejection }),
    };
  }
}

function excerptOf(value: unknown): EditExcerptLine[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((l) => ({
    line: typeof l.line === 'number' ? l.line : 0,
    tag: typeof l.tag === 'string' ? l.tag : '',
    text: typeof l.text === 'string' ? l.text : '',
    ...(l.cut === true ? { cut: true } : {}),
  }));
}
