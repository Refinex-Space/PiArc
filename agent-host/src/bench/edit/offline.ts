// The offline benchmark (no model): careful payloads per task and format, and the same payloads
// with typical mistakes, run through the real tools. Deterministic: the same corpus gives the
// same report.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { EditFormat } from '@piarc/protocol';

import { anchoredText } from '../../tools/anchors.js';
import { numberedText } from '../../tools/line-numbers.js';
import type { EngineBridge } from './bridge.js';
import type { Task } from './corpus.js';
import { diffLines, linesOf, oracle, PERTURBATIONS } from './oracle.js';
import { BenchWorkspace } from './workspace.js';

export const FORMATS: readonly EditFormat[] = ['replace', 'anchored', 'patch'];

/** What happened to one payload. */
export type Outcome = 'exact' | 'refused' | 'wrongFlagged' | 'wrongSilent';

export interface OfflineRow {
  readonly task: string;
  readonly category: string;
  readonly format: EditFormat;
  readonly case: string;
  readonly outcome: Outcome;
  /** Characters of the arguments the model writes (JSON). */
  readonly payloadChars: number;
  readonly calls: number;
}

export interface ReadCost {
  readonly file: string;
  readonly numberedChars: number;
  readonly anchoredChars: number;
}

/** Applies `payloads` in order as one session's Edit calls after one Read. */
async function play(
  bridge: EngineBridge,
  task: Task,
  format: EditFormat,
  payloads: readonly Record<string, unknown>[],
): Promise<{ outcome: Outcome; chars: number }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'piarc-edit-bench-'));
  try {
    const workspace = new BenchWorkspace(dir, task, format, bridge);
    workspace.setup();
    await workspace.read({ path: task.file });
    let warned = false;
    let refused = false;
    for (const payload of payloads) {
      const result = await workspace.edit(payload);
      if (result.isError) refused = true;
      if (result.text.includes('Note: ')) warned = true;
    }
    const chars = payloads.reduce((sum, p) => sum + JSON.stringify(p).length, 0);
    const exact = workspace.done();
    const untouched = workspace.current() === task.base;
    const outcome: Outcome = exact
      ? 'exact'
      : refused && untouched
        ? 'refused'
        : warned || refused
          ? 'wrongFlagged'
          : 'wrongSilent';
    return { outcome, chars };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every task, format and case: careful, minimal context, split into one call per change, and
 * each perturbation. */
export async function runOffline(
  bridge: EngineBridge,
  tasks: readonly Task[],
): Promise<OfflineRow[]> {
  const rows: OfflineRow[] = [];
  for (const task of tasks.filter((t) => t.external === undefined)) {
    const hunks = diffLines(linesOf(task.base), linesOf(task.expected));
    for (const format of FORMATS) {
      const careful = oracle(format, task.file, task.base, hunks);
      const cases: [string, Record<string, unknown>[]][] = [
        ['careful', [careful]],
        ['minimalContext', [oracle(format, task.file, task.base, hunks, { minimal: true })]],
      ];
      // One call per change, every call built on the first Read (stale line numbers after
      // the first call for line anchors).
      if (hunks.length > 1) {
        cases.push(['separateCalls', hunks.map((h) => oracle(format, task.file, task.base, [h]))]);
      }
      for (const [name, perturb] of Object.entries(PERTURBATIONS)) {
        const changed = perturb(format, careful);
        if (changed !== undefined) cases.push([name, [changed]]);
      }
      for (const [name, payloads] of cases) {
        if (process.env.PIARC_EDIT_BENCH_TRACE === '1')
          process.stderr.write(`${task.id} ${format} ${name} ${JSON.stringify(payloads)}\n`);
        const { outcome, chars } = await play(bridge, task, format, payloads);
        if (process.env.PIARC_EDIT_BENCH_TRACE === '1')
          process.stderr.write(`= ${outcome}
`);
        rows.push({
          task: task.id,
          category: task.category,
          format,
          case: name,
          outcome,
          payloadChars: chars,
          calls: payloads.length,
        });
      }
    }
  }
  return rows;
}

/** What a whole-file Read costs in each prefix style. */
export function readCosts(tasks: readonly Task[]): ReadCost[] {
  const seen = new Map<string, ReadCost>();
  for (const task of tasks) {
    if (seen.has(task.file)) continue;
    seen.set(task.file, {
      file: task.file,
      numberedChars: numberedText(task.base).length,
      anchoredChars: anchoredText(task.base).length,
    });
  }
  return [...seen.values()];
}
