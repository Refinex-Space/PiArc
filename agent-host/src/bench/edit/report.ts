// The edit benchmark's reports: JSON with every row, and a Markdown summary.
import type { EditFormat } from '@piarc/protocol';

import type { LiveRun } from './live.js';
import type { OfflineRow, Outcome, ReadCost } from './offline.js';
import { mean, mcnemar, median, wilson } from './stats.js';

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

/** The offline summary: outcomes per format and case, payload sizes, Read costs. */
export function offlineMarkdown(rows: readonly OfflineRow[], reads: readonly ReadCost[]): string {
  const formats = [...new Set(rows.map((r) => r.format))];
  const cases = [...new Set(rows.map((r) => r.case))];
  const outcomes: Outcome[] = ['exact', 'refused', 'wrongFlagged', 'wrongSilent'];
  const out = ['# Edit benchmark (offline)', '', '## Outcomes by case', ''];
  out.push(
    `| case | format | n | ${outcomes.join(' | ')} |`,
    `|---|---|---|${outcomes.map(() => '---').join('|')}|`,
  );
  for (const name of cases) {
    for (const format of formats) {
      const set = rows.filter((r) => r.case === name && r.format === format);
      if (set.length === 0) continue;
      const counts = outcomes.map((o) => String(set.filter((r) => r.outcome === o).length));
      out.push(`| ${name} | ${format} | ${String(set.length)} | ${counts.join(' | ')} |`);
    }
  }
  out.push('', '## Careful payload size (characters of the Edit arguments)', '');
  out.push(
    '| category | ' + formats.join(' | ') + ' |',
    `|---|${formats.map(() => '---').join('|')}|`,
  );
  const categories = [...new Set(rows.map((r) => r.category))];
  for (const category of [...categories, 'all']) {
    const cells = formats.map((format) => {
      const set = rows.filter(
        (r) =>
          r.case === 'careful' &&
          r.format === format &&
          (category === 'all' || r.category === category),
      );
      return String(Math.round(mean(set.map((r) => r.payloadChars))));
    });
    out.push(`| ${category} | ${cells.join(' | ')} |`);
  }
  out.push(
    '',
    '## Read cost of a whole file (characters)',
    '',
    '| file | numbered | anchored | extra |',
    '|---|---|---|---|',
  );
  for (const r of reads) {
    out.push(
      `| ${r.file} | ${String(r.numberedChars)} | ${String(r.anchoredChars)} | ${pct(r.anchoredChars / r.numberedChars - 1)} |`,
    );
  }
  return `${out.join('\n')}\n`;
}

export interface LiveSummary {
  readonly model: string;
  readonly format: EditFormat;
  readonly runs: number;
  readonly errors: number;
  readonly successes: number;
  readonly rate: number;
  readonly low: number;
  readonly high: number;
  readonly editsPerRun: number;
  readonly failedEditRate: number;
  readonly requestsPerRun: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly medianTotalTokens: number;
  readonly editChars: number;
}

export function summarize(runs: readonly LiveRun[]): LiveSummary[] {
  const keys = [...new Set(runs.map((r) => `${r.model}\u0000${r.format}`))];
  return keys.map((key) => {
    const [model = '', format = 'replace'] = key.split('\u0000');
    const all = runs.filter((r) => r.model === model && r.format === format);
    const ok = all.filter((r) => r.error === undefined);
    const successes = ok.filter((r) => r.success).length;
    const edits = ok.reduce((s, r) => s + r.edits, 0);
    const { low, high } = wilson(successes, ok.length);
    return {
      model,
      format: format as EditFormat,
      runs: ok.length,
      errors: all.length - ok.length,
      successes,
      rate: ok.length === 0 ? 0 : successes / ok.length,
      low,
      high,
      editsPerRun: mean(ok.map((r) => r.edits)),
      failedEditRate: edits === 0 ? 0 : ok.reduce((s, r) => s + r.failedEdits, 0) / edits,
      requestsPerRun: mean(ok.map((r) => r.requests)),
      outputTokens: mean(ok.map((r) => r.tokens.output)),
      totalTokens: mean(ok.map((r) => r.tokens.total)),
      medianTotalTokens: median(ok.map((r) => r.tokens.total)),
      editChars: mean(ok.map((r) => r.editChars)),
    };
  });
}

/** Paired comparison of `format` against the replacement format for one model. */
export function paired(runs: readonly LiveRun[], model: string, format: EditFormat) {
  const key = (r: LiveRun) => `${r.task}#${String(r.repeat)}`;
  const base = new Map(
    runs
      .filter((r) => r.model === model && r.format === 'replace' && r.error === undefined)
      .map((r) => [key(r), r]),
  );
  let onlyBase = 0;
  let onlyOther = 0;
  const outputDiff: number[] = [];
  for (const r of runs.filter(
    (x) => x.model === model && x.format === format && x.error === undefined,
  )) {
    const b = base.get(key(r));
    if (b === undefined) continue;
    if (b.success && !r.success) onlyBase += 1;
    if (!b.success && r.success) onlyOther += 1;
    outputDiff.push(r.tokens.output - b.tokens.output);
  }
  return {
    onlyBase,
    onlyOther,
    p: mcnemar(onlyBase, onlyOther),
    outputDiff: mean(outputDiff),
    pairs: outputDiff.length,
  };
}

export function liveMarkdown(runs: readonly LiveRun[]): string {
  const summary = summarize(runs);
  const out = [
    '# Edit benchmark (live)',
    '',
    '| model | format | runs | success | 95% CI | edits/run | failed edits | requests/run | output tok | total tok (mean / median) | errors |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of summary) {
    out.push(
      `| ${s.model} | ${s.format} | ${String(s.runs)} | ${pct(s.rate)} (${String(s.successes)}) | ${pct(s.low)}–${pct(s.high)} | ${s.editsPerRun.toFixed(2)} | ${pct(s.failedEditRate)} | ${s.requestsPerRun.toFixed(2)} | ${Math.round(s.outputTokens).toString()} | ${Math.round(s.totalTokens).toString()} / ${Math.round(s.medianTotalTokens).toString()} | ${String(s.errors)} |`,
    );
  }
  out.push(
    '',
    '## Against the replacement format (same task and repeat)',
    '',
    '| model | format | pairs | only replace succeeded | only this succeeded | McNemar p | mean output token difference |',
    '|---|---|---|---|---|---|---|',
  );
  for (const model of [...new Set(runs.map((r) => r.model))]) {
    for (const format of ['anchored', 'patch'] as const) {
      if (!runs.some((r) => r.model === model && r.format === format)) continue;
      const p = paired(runs, model, format);
      out.push(
        `| ${model} | ${format} | ${String(p.pairs)} | ${String(p.onlyBase)} | ${String(p.onlyOther)} | ${p.p.toFixed(3)} | ${p.outputDiff.toFixed(0)} |`,
      );
    }
  }
  out.push('', '## By category (success)', '');
  const categories = [...new Set(runs.map((r) => r.category))];
  const columns = summary.map((s) => `${s.model} ${s.format}`);
  out.push(`| category | ${columns.join(' | ')} |`, `|---|${columns.map(() => '---').join('|')}|`);
  for (const category of categories) {
    const cells = summary.map((s) => {
      const set = runs.filter(
        (r) =>
          r.model === s.model &&
          r.format === s.format &&
          r.category === category &&
          r.error === undefined,
      );
      return `${String(set.filter((r) => r.success).length)}/${String(set.length)}`;
    });
    out.push(`| ${category} | ${cells.join(' | ')} |`);
  }
  return `${out.join('\n')}\n`;
}
