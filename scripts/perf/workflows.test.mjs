// T44-A02: the PR-lane performance smoke runs on macOS and Windows (in the Nightly workflow
// since ADR-0112), and Performance Nightly runs the full measurement and the shortened long run
// on both; the files parse.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { isRecord, repoRoot } from '../lib/repo.mjs';

/**
 * The `run` commands of `job` in `file`, and the job's matrix OSes.
 * @param {string} file
 * @param {string} job
 */
async function job(file, job) {
  /** @type {unknown} */
  const doc = parse(await readFile(path.join(repoRoot, '.github', 'workflows', file), 'utf8'));
  const jobs = isRecord(doc) && isRecord(doc.jobs) ? doc.jobs : {};
  const found = jobs[job];
  if (!isRecord(found)) throw new Error(`${file} has no job ${job}`);
  const steps = Array.isArray(found.steps) ? found.steps : [];
  const matrix =
    isRecord(found.strategy) && isRecord(found.strategy.matrix) ? found.strategy.matrix : {};
  return {
    steps: steps.filter(isRecord),
    runs: steps.flatMap((step) =>
      isRecord(step) && typeof step.run === 'string' ? [step.run] : [],
    ),
    os: Array.isArray(matrix.os) ? matrix.os : [],
    lanes: Array.isArray(matrix.lane) ? matrix.lane : [],
    concurrency: isRecord(doc) ? doc.concurrency : undefined,
    env: steps.flatMap((step) => (isRecord(step) && isRecord(step.env) ? [step.env] : [])),
  };
}

describe('performance pipelines', () => {
  it('runs the PR-lane smoke nightly on both platforms', async () => {
    const desktop = await job('nightly.yml', 'desktop-release');
    expect(desktop.os).toEqual(['macos-latest', 'windows-latest']);
    const smoke = desktop.runs.find((run) => run.startsWith('node scripts/perf/run.mjs --lane pr'));
    expect(smoke).toBe(
      "node scripts/perf/run.mjs --lane pr --runs 5 ${{ runner.os == 'macOS' && '--record-only' || '' }}",
    );
  });

  it('runs the full measurement and the one-hour long run nightly on both platforms', async () => {
    const nightly = await job('perf-nightly.yml', 'perf');
    expect(nightly.os).toEqual(['macos-latest', 'windows-latest']);
    expect(nightly.lanes).toEqual(['nightly', 'long']);
    expect(nightly.steps.find((step) => step.name === 'Full measurement')?.if).toBe(
      "matrix.lane == 'nightly'",
    );
    expect(nightly.steps.find((step) => step.name === 'Shortened long run (one hour)')?.if).toBe(
      "matrix.lane == 'long'",
    );
    expect(nightly.concurrency).toEqual({
      group:
        "perf-${{ github.ref }}-${{ startsWith(github.ref, 'refs/heads/perf/reference-') && github.sha || 'current' }}",
      'cancel-in-progress': "${{ startsWith(github.ref, 'refs/heads/chore/release-') }}",
    });
    expect(nightly.runs).toContain('node scripts/perf/run.mjs --lane nightly');
    expect(nightly.runs).toContain('node scripts/perf/run.mjs --lane long');
    expect(nightly.env).toContainEqual({ PIARC_LONG_RUN_HOURS: '1' });
    const reports = await job('perf-nightly.yml', 'reports');
    expect(reports.os).toEqual(nightly.os);
    expect(
      reports.runs.some(
        (command) =>
          command.includes('nightly/report.json') && command.includes('long/report.json'),
      ),
    ).toBe(true);
  });
});

it('keeps release checks scheduled when an independent desktop test fails', async () => {
  // The release checks run in their own job, beside the L4 shards; within it the performance
  // smoke runs last and a failed development package does not skip the release checks.
  const { steps } = await job('nightly.yml', 'desktop-release');
  const development = steps.find((step) => step.name === 'Package the development flavor');
  const release = steps.find((step) => step.name === 'Package the release flavor');
  expect(release?.id).toBe('release');
  expect(development?.id).toBe('development');
  expect(steps.indexOf(release ?? {})).toBeLessThan(steps.indexOf(development ?? {}));
  expect(steps.find((step) => step.name === 'Performance smoke')?.if).toBe(
    "${{ !cancelled() && steps.development.outcome == 'success' }}",
  );
  const l4 = await job('nightly.yml', 'desktop-l4');
  expect(
    l4.runs.some((run) => run.includes('check:fuses') || run.includes('--flavor release')),
  ).toBe(false);
  for (const command of [
    'npm run check:fuses',
    'node scripts/ci/check-release-runtime.mjs',
    'node scripts/ci/check-app-layout.mjs --flavor release',
  ]) {
    expect(steps.find((step) => step.run === command)?.if).toBe(
      "${{ !cancelled() && steps.release.outcome == 'success' }}",
    );
  }
});

it('caches only locked speech downloads before desktop packaging jobs', async () => {
  for (const file of ['ci.yml', 'nightly.yml', 'perf-nightly.yml', 'release.yml']) {
    /** @type {unknown} */
    const doc = parse(await readFile(path.join(repoRoot, '.github', 'workflows', file), 'utf8'));
    if (!isRecord(doc) || !isRecord(doc.jobs)) throw new Error(file);
    for (const [name, definition] of Object.entries(doc.jobs)) {
      if (!isRecord(definition) || !Array.isArray(definition.steps)) continue;
      const steps = definition.steps.filter(isRecord);
      const pack = steps.findIndex(
        (step) => typeof step.run === 'string' && step.run.includes('npm run package:desktop'),
      );
      if (pack < 0) continue;
      expect(
        steps.slice(0, pack).some((step) => step.uses === './.github/actions/cache-speech-assets'),
        file + '/' + name,
      ).toBe(true);
    }
  }
  const action = await readFile(
    path.join(repoRoot, '.github/actions/cache-speech-assets/action.yml'),
    'utf8',
  );
  expect(action).toContain('path: .tools/cache/speech');
  expect(action).toContain("hashFiles('third-party/speech-assets.lock.json')");
});
