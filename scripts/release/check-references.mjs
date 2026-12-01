// Fail before allocating packaging runners when the hosted performance gate cannot judge a release.
import path from 'node:path';
import { isMain, isRecord, readJsonFile, repoRoot } from '../lib/repo.mjs';
import { METRICS } from '../perf/metrics.mjs';

/** @param {unknown} report @param {string} platform @param {string} machine @param {import('../perf/metrics.mjs').Lane} lane */
export function referenceProblems(report, platform, machine, lane) {
  if (
    !isRecord(report) ||
    report.platform !== platform ||
    report.machine !== machine ||
    report.lane !== lane ||
    !isRecord(report.values)
  )
    return ['reference identity or values'];
  const values = report.values;
  return METRICS.filter((metric) => metric.lanes.includes(lane))
    .filter((metric) => !Number.isFinite(values[metric.id]))
    .map((metric) => metric.id);
}

if (isMain(import.meta.url)) {
  for (const { system, arch } of [
    { system: 'darwin', arch: 'arm64' },
    { system: 'win32', arch: 'x64' },
  ]) {
    const machine = 'github-' + arch;
    for (const lane of /** @type {const} */ (['nightly', 'long'])) {
      const file = path.join(
        repoRoot,
        'scripts',
        'perf',
        'baselines',
        `${system}-${machine}-${lane}.json`,
      );
      const problems = referenceProblems(readJsonFile(file), system + '-' + arch, machine, lane);
      if (problems.length)
        throw new Error(`${path.basename(file)}: invalid or missing ${problems.join(', ')}`);
    }
  }
  console.log('Hosted performance reference coverage is complete for macOS and Windows.');
}
