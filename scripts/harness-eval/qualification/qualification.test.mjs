import path from 'node:path';
import { expect, it } from 'vitest';
import { readJsonFile } from '../../lib/repo.mjs';
import { directory, loadSuite } from '../fixtures.mjs';
import { freeze, parse } from '../experiment.mjs';

it('freezes all 36 pairs, sufficient worst-case budgets, both images and task-level analysis', () => {
  const def = parse(readJsonFile(path.join(directory, 'experiments', 'qualification.json')));
  const p = freeze(def);
  expect(p.products.map((s) => s.build?.commit)).toEqual([
    'c96793d2e68a93c518d8d82d81e38fbd18a00338',
    'c2afadd2086ed7b2f3dfaf6747ec9ccc3d9b8e58',
  ]);
  expect(p.schedule).toHaveLength(72);
  expect(new Set(p.schedule.map((r) => r.pairId)).size).toBe(36);
  expect(p.definition.limits.totalTokens).toBeGreaterThanOrEqual(
    p.estimate.maxModelRequests * p.definition.limits.contextTokens,
  );
  expect(p.definition.limits.batchSeconds).toBeGreaterThanOrEqual(72 * 120);
  expect(Object.keys(p.definition.qualification?.difficulty ?? {}).sort()).toEqual(
    loadSuite()
      .tasks.map((e) => e.id)
      .sort(),
  );
  expect(p.conditions.disabled).toEqual(
    expect.arrayContaining(['WorkspaceCapabilities', 'PrepareWorkspace', 'Agent', 'Todo']),
  );
  expect(p.conditions.subagentRequests).toBe(0);
  expect(p.conditions.auxiliaryRequests).toBe(0);
});
