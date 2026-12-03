// No product or provider is started. Compare the independently regraded assertions to each original.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMain, isRecord, readJsonFile, repoRoot } from '../../lib/repo.mjs';
import { fileHash, loadSuite } from '../fixtures.mjs';
import { graderHash, regrade, save } from '../grade.mjs';
import { newDirectory, qualificationRoot } from '../experiment.mjs';

export function replayHistory() {
  const suite = loadSuite(),
    output = newDirectory('historical-regrade', qualificationRoot),
    summaries = [];
  for (const [stage, name] of /** @type {const} */ ([
    ['H02', 'eval-baseline'],
    ['H13', 'tool-prompt'],
    ['H14', 'orchestration'],
  ])) {
    const indexFile = path.join(repoRoot, 'docs', 'research', 'harness-' + name + '-index.json');
    const index = readJsonFile(indexFile);
    if (!isRecord(index)) throw new Error('invalid-historical-index');
    const rows = Array.isArray(index.trials)
      ? index.trials.filter(isRecord)
      : Array.isArray(index.runs)
        ? index.runs
            .filter(isRecord)
            .flatMap((r) => (Array.isArray(r.records) ? r.records.filter(isRecord) : []))
        : [];
    if (!rows.length) throw new Error('no-historical-records');
    const wanted = new Map(rows.map((r) => [r.trialId, r]));
    const checked = [];
    const root = path.join(qualificationRoot, '..', stage);
    for (const folder of readdirSync(root).filter((f) => /^batch-[A-Za-z0-9]+$/.test(f))) {
      for (const trial of readdirSync(path.join(root, folder)).filter((f) =>
        /^trial-[1-9][0-9]*-[a-z][a-z0-9-]*$/.test(f),
      )) {
        const file = path.join(root, folder, trial, 'trial-manifest.json'),
          m = readJsonFile(file);
        if (!isRecord(m)) throw new Error('invalid-historical-manifest');
        const r = wanted.get(m.trialId);
        if (!r) continue;
        const mh = fileHash(file),
          observation = path.join(path.dirname(file), 'observation.json'),
          oh = fileHash(observation),
          result = regrade(suite, file);
        if (
          (r.manifestSha256 && r.manifestSha256 !== mh) ||
          (r.artifactSha256 && r.artifactSha256 !== oh) ||
          (r.h01Verdict ??
            (r.gradable === true ? (r.passed === true ? 'pass' : 'fail') : 'invalid')) !==
            result.verdict ||
          !isDeepStrictEqual(m.assertions, result.assertions) ||
          fileHash(file) !== mh ||
          fileHash(observation) !== oh
        )
          throw new Error('historical-regrade-mismatch');
        checked.push({
          trialId: r.trialId,
          verdict: result.verdict,
          assertions: result.assertions.length,
          manifestSha256: mh,
          artifactSha256: oh,
        });
        wanted.delete(m.trialId);
      }
    }
    if (wanted.size) throw new Error('missing-historical-trial');
    summaries.push({
      stage,
      indexSha256: fileHash(indexFile),
      trials: checked.length,
      pass: checked.filter((t) => t.verdict === 'pass').length,
      fail: checked.filter((t) => t.verdict === 'fail').length,
      assertions: checked.reduce((n, t) => n + t.assertions, 0),
      records: checked,
    });
  }
  const file = path.join(output, 'report.json');
  save(file, { graderVersion: suite.graderVersion, graderSha256: graderHash(), runs: summaries });
  console.log(
    path.relative(repoRoot, file),
    JSON.stringify(
      summaries.map(({ stage, trials, pass, fail, assertions }) => ({
        stage,
        trials,
        pass,
        fail,
        assertions,
      })),
    ),
  );
}
if (isMain(import.meta.url)) replayHistory();
