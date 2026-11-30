// The CI workflow's contract with the main ruleset (ADR-0112): the required checks always
// report, pass only when the change was classified and the work it needs passed, and the work
// follows the change's scope.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { isRecord, repoRoot } from '../lib/repo.mjs';

/** @returns {Promise<Record<string, unknown>>} */
async function workflow() {
  /** @type {unknown} */
  const doc = parse(await readFile(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8'));
  if (!isRecord(doc)) throw new Error('ci.yml is not a mapping');
  return doc;
}

/**
 * @param {Record<string, unknown>} doc
 * @param {string} name
 * @returns {Record<string, unknown>}
 */
function job(doc, name) {
  const found = isRecord(doc.jobs) ? doc.jobs[name] : undefined;
  if (!isRecord(found)) throw new Error(`ci.yml has no job ${name}`);
  return found;
}

/** @param {Record<string, unknown>} found */
function runs(found) {
  const steps = Array.isArray(found.steps) ? found.steps : [];
  return steps.flatMap((step) =>
    isRecord(step) && typeof step.run === 'string' ? [step.run] : [],
  );
}

describe('CI workflow', () => {
  it('reports the required checks on every run, from jobs that need the classification', async () => {
    const doc = await workflow();
    /** @type {[string, string][]} */
    const gates = [
      ['verify', 'verify-run'],
      ['desktop', 'desktop-smoke'],
    ];
    for (const [name, covers] of gates) {
      const gate = job(doc, name);
      expect(gate.if, name).toBe('${{ always() }}');
      expect(gate.needs, name).toEqual(['changes', covers]);
      const script = runs(gate).join('\n');
      expect(script, name).toContain('test "$CHANGES" = success');
      // Skipped passes only for prose.
      expect(script, name).toContain('test "$SCOPE" = docs && test "$RESULT" = skipped');
    }
    expect(job(doc, 'verify').name).toBe('verify (${{ matrix.os }})');
    expect(job(doc, 'desktop').name).toBe('desktop L4 (${{ matrix.os }})');
  });

  it('runs verify and the L4 smoke for any change but prose, verify in the change’s scope', async () => {
    const doc = await workflow();
    const verify = job(doc, 'verify-run');
    const smoke = job(doc, 'desktop-smoke');
    for (const found of [verify, smoke]) {
      expect(found.needs).toBe('changes');
      expect(found.if).toBe("${{ needs.changes.outputs.scope != 'docs' }}");
    }
    expect(runs(verify)).toContain('npm run verify -- --scope ${{ env.SCOPE }}');
    expect(smoke.env).toMatchObject({ PIARC_L4_SET: 'smoke' });
    expect(runs(smoke)).toContain('npm run test:e2e -w @piarc/desktop -- --project dev');
  });

  it('classifies pull requests against their base and checks main in full', async () => {
    const doc = await workflow();
    expect(doc.on).toMatchObject({ push: { branches: ['main'] } });
    const changes = job(doc, 'changes');
    expect(runs(changes)).toContain('node scripts/ci/changes.mjs --base "$BASE"');
  });
});
