import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';
import { gateway } from './gateway.mjs';

const limits = {
  requestsPerTrial: 7,
  requestsTotal: 7,
  contextTokens: 65536,
  outputTokensPerRequest: 1024,
  totalTokens: 300000,
  trialSeconds: 120,
  batchSeconds: 120,
  maxSpendUsd: 0,
};
/** @type {import('./experiment.mjs').Side} */
const side = {
  id: 'test',
  role: 'candidate',
  product: 'piarc',
  commit: null,
  cliVersion: null,
  provider: 'fixture',
  transport: 'scripted',
  model: 'h14-script',
  snapshot: 'scripted-v1',
  effort: 'off',
  profile: 'h14-readonly',
  script: 'exercise',
};

/** @param {number} cap @param {(g:Awaited<ReturnType<typeof gateway>>,post:(route:string,tools:string[])=>Promise<number>,ledger:import('./gateway.mjs').Ledger)=>Promise<void>} exercise */
async function withGateway(cap, exercise) {
  const ledger = { requests: 0, reservedTokens: 0, reservedUsd: 0 };
  const g = await gateway(
    side,
    'read-only-config',
    { ...limits, requestsPerTrial: cap },
    ledger,
    null,
    new AbortController(),
    undefined,
    undefined,
    { name: 'h14-calibrate-routing' },
  );
  const post = async (/** @type {string} */ route, /** @type {string[]} */ names) => {
    const r = await fetch(g.url + '/' + route + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + g.key, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: side.model,
        stream: true,
        messages: [{ role: 'user', content: 'Synthetic observation.' }],
        tools: names.map((name) => ({ type: 'function', function: { name } })),
      }),
    });
    await r.text();
    return r.status;
  };
  try {
    await exercise(g, post, ledger);
  } finally {
    await g.close();
  }
}

it('charges parent and child against one trial ceiling, including a denied attempt', async () => {
  await withGateway(3, async (g, post, ledger) => {
    expect(await post('main', ['Agent', 'TodoWrite', 'Read'])).toBe(200);
    expect(await post('subagent', ['Read'])).toBe(200);
    expect(await post('subagent', ['Read'])).toBe(200);
    expect(await post('main', ['Read', 'TodoWrite', 'Agent'])).toBe(403);
    expect([
      g.usage.main.requests,
      g.usage.subagent.requests,
      g.usage.auxiliary.requests,
      ledger.requests,
    ]).toEqual([1, 2, 0, 3]);
    expect(g.stats().blocked).toBe('model-request-budget');
  });
});

it('never lends the remaining parent budget to a third checker request, auxiliary, or a writable checker', async () => {
  await withGateway(7, async (g, post, ledger) => {
    await post('subagent', ['Read']);
    await post('subagent', ['Read']);
    expect(await post('subagent', ['Read'])).toBe(403);
    expect(g.stats().blocked).toBe('child-request-budget');
    expect(ledger.requests).toBe(2);
  });
  await withGateway(7, async (g, post, ledger) => {
    expect(await post('aux', ['Read'])).toBe(403);
    expect(g.stats().blocked).toBe('auxiliary-request-budget');
    expect(ledger.requests).toBe(0);
  });
  await withGateway(7, async (g, post, ledger) => {
    expect(await post('subagent', ['Read', 'Write'])).toBe(403);
    expect(g.stats().blocked).toBe('unexpected-orchestration-channel');
    expect(ledger.requests).toBe(0);
  });
});

it.each([false, true])(
  'admits only one checker with the preselected provider (explicit foreground=%s)',
  (explicit) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'h14 evaluation '));
    const hook = path.join(dir, 'guard.mjs');
    copyFileSync(new URL('./orchestration-guard.mjs', import.meta.url), hook);
    const input = {
      subagent_type: 'contract-check',
      description: 'Check inputs',
      prompt: 'Read the assigned file.',
    };
    const run = (/** @type {Record<string,unknown>} */ args) =>
      spawnSync(process.execPath, [hook], {
        input: JSON.stringify({ tool_name: 'Agent', tool_input: args }),
      }).status;
    try {
      for (const extra of [
        { subagent_type: 'general-purpose' },
        { model: 'another' },
        { run_in_background: true },
        { run_in_background: 'false' },
        { isolation: 'worktree' },
      ]) {
        expect(run({ ...input, ...extra })).toBe(2);
        expect(existsSync(path.join(dir, 'checker-used'))).toBe(false);
      }
      expect(run(explicit ? { ...input, run_in_background: false } : input)).toBe(0);
      expect(run(input)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
