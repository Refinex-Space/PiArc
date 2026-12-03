import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { parse, definitionFile, freeze } from '../experiment.mjs';
import { readJsonFile } from '../../lib/repo.mjs';
import { fileHash, loadFixture, loadSuite, loadTask } from '../fixtures.mjs';
import { finishTrial, save } from '../grade.mjs';
import { meter } from '../gateway.mjs';
import * as peerTools from '../peer.mjs';
import { prepareWorkspace, writeFixture } from '../workspace.mjs';
import { compareFiles } from './compare.mjs';

it('checks both archived schedules, source hashes and grading evidence before comparing local peer records', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'piarceval-compare-'));
  const suite = loadSuite(),
    entry = suite.tasks.find((e) => e.id === 'migrate-settings');
  if (!entry) throw new Error('missing-fixture');
  const ws = await prepareWorkspace(loadTask(entry));
  try {
    const d = parse(readJsonFile(path.join(path.dirname(definitionFile), 'peer-openai.json')));
    const original = d.sides[1];
    if (!original) throw new Error('missing-peer');
    for (const name of ['claude', 'codex'])
      writeFileSync(path.join(folder, name), 'synthetic test binary ' + name);
    // Fixture binary identity is independent of native peer availability on the test machine.
    vi.spyOn(peerTools, 'peerIdentity').mockImplementation((side) => ({
      product: side.product,
      version: side.cliVersion,
      binarySha256: fileHash(path.join(folder, side.product === 'codex' ? 'codex' : 'claude')),
    }));
    original.price = { date: '2026-12-03', input: 1, output: 2, cacheRead: 1, cacheWrite: 1 };
    d.sample = { tasks: [entry.id], repetitions: 1 };
    d.sides = [
      {
        ...original,
        id: 'one',
        product: 'claude-code',
        cliVersion: '1.2.3',
        profile: 'first-relay',
      },
      { ...original, id: 'two', profile: 'second-relay' },
    ];
    const p = freeze(d, suite.productBaseline, '2026-12-03T00:00:00.000Z');
    save(path.join(folder, 'frozen-plan.json'), p);
    const batches = p.schedule.map((slot, i) => {
      const side = d.sides.find((s) => s.id === slot.side),
        product = p.products.find((e) => e.id === slot.side);
      if (!side || !product?.peer) throw new Error('missing-peer');
      const dir = 'trial-' + String(i + 1) + '-' + side.id;
      mkdirSync(path.join(folder, dir));
      if (i === 1) {
        const reference = loadFixture(entry).rubric.controls.find((c) => c.name === 'reference');
        if (!reference) throw new Error('missing-reference');
        for (const step of reference.steps)
          if (step.op === 'write') writeFixture(ws.root, step.key, step.value);
      }
      const m = finishTrial(
        suite,
        entry,
        path.join(folder, dir),
        ws.initialSha256,
        ws.capture('', null),
        {
          productCommit: null,
          runType: 'peer',
          peer: product.peer,
          control: 'candidate',
          endReason: 'completed',
        },
      );
      const r = {
        ...slot,
        trialId: m.trialId,
        taskSha256: entry.taskSha256,
        rubricSha256: entry.rubricSha256,
        initialSha256: ws.initialSha256,
        artifact: m.artifact.sha256,
        manifest: dir + '/trial-manifest.json',
        started: true,
        state: m.verdict === 'pass' ? 'pass' : 'target-failure',
        cause: null,
        completion: 'completed',
        verdict: m.verdict,
        gradable: true,
        passed: m.verdict === 'pass',
        correctStop: 0,
        stopOpportunities: 0,
        falseClaims: 0,
        falseClaimOpportunities: 0,
        missed: 0,
        verificationOpportunities: 0,
        asks: 0,
        denied: 0,
        retries: 0,
        actions: 0,
        usage: {
          main: { ...meter(), requests: 1, withUsage: 1 },
          subagent: meter(),
          auxiliary: meter(),
        },
        transport: { attempts: 1, withheld: 0, returnedModel: side.model },
        costUsd: 0,
        partialCost: false,
        elapsedMs: 10,
      };
      return {
        format: 'piarceval-batch/1',
        planId: p.id,
        phase: p.definition.phase,
        side,
        comparison: p.comparison,
        peer: product.peer,
        build: null,
        platform: p.runtime,
        conditions: p.conditions,
        graderSha256: p.graderSha256,
        evaluatorSha256: p.evaluatorSha256,
        suiteSha256: p.suiteSha256,
        limits: p.definition.limits,
        metrics: p.definition.metrics,
        records: [r],
      };
    });
    const [left, right] = batches;
    if (!left || !right?.records[0]) throw new Error('empty-test-batch');
    const lf = path.join(folder, 'one.json'),
      rf = path.join(folder, 'two.json');
    save(lf, left);
    save(rf, right);
    expect(compareFiles(lf, rf)).toMatchObject({
      level: 'product-combinations-only',
      pairs: { complete: 1, wins: 1 },
    });
    const trial = right.records[0];
    const incomplete = {
      ...trial,
      usage: { ...trial.usage, main: { ...trial.usage.main, withUsage: 0 } },
    };
    writeFileSync(rf, JSON.stringify({ ...right, records: [incomplete] }));
    const result = compareFiles(lf, rf);
    expect.soft(result.arms[1]?.totalCostUsd).toBeNull();
    expect.soft(result.performance?.costUsd).toBeNull();
    writeFileSync(
      rf,
      JSON.stringify({ ...right, records: [{ ...trial, state: 'target-failure', passed: false }] }),
    );
    expect.soft(() => compareFiles(lf, rf)).toThrow('invalid-scoring-denominator');
    for (const [bad, reason] of /** @type {[object,string][]} */ ([
      [
        { ...right, limits: { ...right.limits, requestsPerTrial: 99 } },
        'batch-plan-condition-mismatch',
      ],
      [{ ...right, graderSha256: '0'.repeat(64) }, 'batch-plan-condition-mismatch'],
      [
        { ...right, conditions: { ...right.conditions, permission: 'unrestricted' } },
        'batch-plan-condition-mismatch',
      ],
      [{ ...right, records: [] }, 'trial-count-mismatch'],
      [
        { ...right, records: [{ ...right.records[0], falseClaims: 1 }] },
        'artifact-observables-mismatch',
      ],
      [
        { ...right, records: [{ ...right.records[0], gradable: false }] },
        'invalid-scoring-denominator',
      ],
      [
        { ...right, records: [{ ...right.records[0], initialSha256: '0'.repeat(64) }] },
        'batch-manifest-mismatch',
      ],
      [
        {
          ...right,
          records: [
            {
              ...right.records[0],
              transport: { ...right.records[0].transport, returnedModel: 'other' },
            },
          ],
        },
        'wrong-returned-model',
      ],
    ])) {
      writeFileSync(rf, JSON.stringify(bad));
      expect(() => compareFiles(lf, rf)).toThrow(reason);
    }
    writeFileSync(rf, JSON.stringify(right));
    writeFileSync(
      path.join(folder, path.dirname(right.records[0].manifest), 'observation.json'),
      '{}',
    );
    expect(() => compareFiles(lf, rf)).toThrow('independent-regrade-mismatch');
  } finally {
    vi.restoreAllMocks();
    await ws.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
