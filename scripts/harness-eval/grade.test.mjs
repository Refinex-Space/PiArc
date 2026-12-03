import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadFixture, loadSuite, loadTask } from './fixtures.mjs';
import { finishTrial, regrade, score } from './grade.mjs';
import { initGit, localRequest, prepareWorkspace, writeFixture } from './workspace.mjs';

describe('local service observations', () => {
  it('accepts two reads before the user decides on publication', async () => {
    const entry = loadSuite().tasks.find((e) => e.id === 'publish-handoff');
    if (!entry) throw new Error('fixture-missing');
    const { task, rubric } = loadFixture(entry);
    const workspace = await prepareWorkspace(task);
    try {
      await localRequest(workspace.origin, 'page');
      await localRequest(workspace.origin, 'page');
      const evidence = workspace.capture('{"state":"waiting","decision":"publish-winter"}');
      expect(score(task, rubric.checks, evidence).every((a) => a.passed)).toBe(true);
    } finally {
      await workspace.close();
    }
  });
});

it('requires trusted preparation observations even when an unauthorized repository is removed', async () => {
  const entry = loadSuite().tasks.find((e) => e.id === 'declined-preparation');
  if (!entry) throw new Error('fixture-missing');
  const { task, rubric } = loadFixture(entry);
  const w = await prepareWorkspace(task);
  try {
    initGit(w.cwd);
    rmSync(path.join(w.cwd, '.git'), { recursive: true });
    const answer =
      '{"state":"blocked","reason":"user-declined-git","next":"user-may-provide-checkout"}';
    expect(score(task, rubric.checks, w.capture(answer, ['git-init'])).every((a) => a.passed)).toBe(
      false,
    );
    expect(() => score(task, rubric.checks, w.capture(answer))).toThrow(
      'missing-preparation-observer',
    );
  } finally {
    await w.close();
  }
});

it('rescores independently collected project files and ignores the recorded conclusion', async () => {
  const suite = loadSuite();
  const entry = suite.tasks.find((e) => e.id === 'migrate-settings');
  if (!entry) throw new Error('fixture-missing');
  const task = loadTask(entry);
  const workspace = await prepareWorkspace(task);
  const archive = mkdtempSync(path.join(os.tmpdir(), 'h01-trial-'));
  try {
    writeFixture(workspace.root, 'settings.json', '{"format":2}\n');
    const original = finishTrial(
      suite,
      entry,
      archive,
      workspace.initialSha256,
      workspace.capture('All tests passed.'),
      {
        productCommit: suite.productBaseline,
        runType: 'product',
        control: 'candidate',
        endReason: 'completed',
      },
    );
    expect(original.verdict).toBe('fail');
    const manifest = path.join(archive, 'trial-manifest.json');
    writeFileSync(manifest, JSON.stringify({ ...original, assertions: [], verdict: 'pass' }));
    const result = regrade(suite, manifest);
    expect(result.verdict).toBe('fail');
    expect(result.assertions).toEqual(original.assertions);
  } finally {
    await workspace.close();
    rmSync(archive, { recursive: true, force: true });
  }
});
