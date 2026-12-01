import { expect, it } from 'vitest';
import { METRICS } from '../perf/metrics.mjs';
import { referenceProblems } from './check-references.mjs';

const values = Object.fromEntries(
  METRICS.filter((m) => m.lanes.includes('long')).map((m) => [m.id, 0]),
);
const reference = { platform: 'win32-x64', machine: 'github-x64', lane: 'long', values };
it('requires every measurement for the correct platform and lane; zero growth is valid', () => {
  expect(referenceProblems(reference, 'win32-x64', 'github-x64', 'long')).toEqual([]);
  expect(referenceProblems(reference, 'darwin-arm64', 'github-arm64', 'long')).not.toEqual([]);
  expect(
    referenceProblems({ ...reference, values: {} }, 'win32-x64', 'github-x64', 'long'),
  ).toHaveLength(3);
  expect(
    referenceProblems(
      { ...reference, values: { ...values, 'long-run-growth-main': null } },
      'win32-x64',
      'github-x64',
      'long',
    ),
  ).toEqual(['long-run-growth-main']);
});

it('keeps the checked-in release references complete when the metric list changes', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  execFileSync(process.execPath, [
    fileURLToPath(new URL('./check-references.mjs', import.meta.url)),
  ]);
});
