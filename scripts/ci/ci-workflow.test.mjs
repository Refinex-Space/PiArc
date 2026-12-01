// ADR-0123: fast PR feedback, opt-in diagnostics and a single tag-to-draft path.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { isRecord, repoRoot } from '../lib/repo.mjs';

/** @param {string} name */
async function workflow(name) {
  /** @type {unknown} */
  const doc = parse(await readFile(path.join(repoRoot, '.github/workflows', name), 'utf8'));
  if (!isRecord(doc) || !isRecord(doc.on) || !isRecord(doc.jobs))
    throw new Error('Invalid workflow: ' + name);
  return { triggers: doc.on, jobs: doc.jobs, permissions: doc.permissions };
}
it('runs one read-only quick check for a PR, without a second push build', async () => {
  const { triggers, jobs, permissions } = await workflow('ci.yml');
  expect(Object.keys(triggers).sort()).toEqual(['pull_request', 'workflow_dispatch']);
  expect(permissions).toEqual({ contents: 'read' });
  expect(Object.keys(jobs)).toEqual(['quick']);
  const job = jobs.quick;
  if (!isRecord(job) || !Array.isArray(job.steps)) throw new Error('Missing quick check');
  expect(job['runs-on']).toBe('ubuntu-latest');
  const steps = job.steps.filter(isRecord);
  expect(steps.some((s) => s.run === 'npm run typecheck')).toBe(true);
  expect(steps.some((s) => typeof s.run === 'string' && s.run.includes('vitest run'))).toBe(true);
  expect(JSON.stringify(steps)).not.toMatch(
    /npm run verify|package:desktop|playwright test|cargo test/,
  );
});
it.each(['nightly.yml', 'perf-nightly.yml', 'l3-nightly.yml'])(
  'keeps %s available on demand',
  async (file) => {
    const { triggers, jobs } = await workflow(file);
    expect(Object.keys(triggers)).toEqual(['workflow_dispatch']);
    expect(Object.keys(jobs).length).toBeGreaterThan(0);
  },
);
it('builds four release targets, then uses protected signing for tag pushes', async () => {
  const { triggers, jobs } = await workflow('release.yml');
  expect(triggers.push).toEqual({ tags: ['v*'] });
  // A tag packages and signs. Full PR qualification and diagnostic dispatches belong elsewhere.
  expect(Object.keys(jobs).sort()).toEqual([
    'assemble',
    'check',
    'package-macos',
    'package-windows',
    'publish',
  ]);
  expect(JSON.stringify(jobs)).not.toMatch(
    /npm run (?:verify|l3)\b|scripts\/perf\/run\.mjs|(?:l3-nightly|perf-nightly|nightly)\.yml|playwright test/,
  );
  expect(JSON.stringify(jobs.check)).not.toContain('check-references');
  for (const name of ['package-macos', 'package-windows'])
    expect(JSON.stringify(jobs[name])).toMatch(/x64[\s\S]*arm64|arm64[\s\S]*x64/);
  expect(jobs.publish).toMatchObject({ environment: 'release' });
  expect(JSON.stringify(jobs.publish)).toContain('assemble');
  expect(JSON.stringify(jobs.publish)).toContain("github.event_name == 'push'");
  expect(JSON.stringify(jobs.publish)).toContain('--draft');
});
