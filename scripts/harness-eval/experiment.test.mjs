import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readJsonFile } from '../lib/repo.mjs';
import { definitionFile, freeze, parse, readPlan } from './experiment.mjs';
import { diagnostic } from './diagnostics.mjs';
import { gateway, loopback } from './gateway.mjs';
import { manualRoute } from './relay.mjs';
import { loadSuite } from './fixtures.mjs';

describe('frozen paired evaluation', () => {
  it('replays an identical evaluator at a different Git HEAD and rejects stale plan identities', () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'piarceval-frozen-')),
      file = path.join(folder, 'frozen.json');
    try {
      const d = diagnostic(['invoice-compat', 'declined-preparation']);
      const old = d.sides[0];
      if (!old) throw new Error('missing-product');
      // This test exercises plan replay. The full product image is hashed by the separate
      // native diagnostics. A small local CLI distribution is enough to bind both sides here.
      writeFileSync(path.join(folder, 'codex'), 'synthetic-cli-distribution');
      vi.stubEnv('PATH', folder);
      const peer = /** @type {const} */ ({
        role: 'peer',
        product: 'codex',
        commit: null,
        cliVersion: '0.172.0',
      });
      d.sides = [
        { ...old, ...peer, id: 'first' },
        { ...old, ...peer, id: 'second' },
      ];
      const frozen = freeze(d, loadSuite().productBaseline, '2026-12-03T00:00:00.000Z');
      writeFileSync(file, JSON.stringify(frozen));
      expect(readPlan(file).id).toBe(frozen.id);
      expect(frozen.schedule[0]?.pairId).toBe(frozen.schedule[1]?.pairId);
      expect(frozen.schedule[0]?.side).not.toBe(frozen.schedule[1]?.side);
      for (const field of ['model', 'budget', 'version']) {
        const changed = structuredClone(frozen);
        const side = changed.definition.sides[0],
          task = changed.tasks[0];
        if (!side || !task) throw new Error('empty-plan');
        if (field === 'model') side.model = 'different-model';
        if (field === 'budget') changed.definition.limits.requestsTotal++;
        if (field === 'version') task.version = '9.0.0';
        writeFileSync(file, JSON.stringify(changed));
        expect(() => readPlan(file)).toThrow('frozen-plan-identity-mismatch');
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true });
    }
  });
  it('declares unequal provider snapshots incomparable even across two installed products', () => {
    const d = parse(readJsonFile(path.join(path.dirname(definitionFile), 'peer-anthropic.json')));
    const peer = d.sides[1];
    if (!peer) throw new Error('missing-peer');
    peer.snapshot = 'different-release';
    expect(freeze(d).comparison).toEqual({ level: 'incomparable', differences: ['snapshot'] });
  });
  it('refuses remote addresses and missing manual approval before any request', async () => {
    expect(() => loopback('https://example.invalid')).toThrow('local-endpoint-unavailable');
    expect(() => loopback('http://127.0.0.1:1234@outside.invalid')).toThrow(
      'local-endpoint-unavailable',
    );
    const side = diagnostic(['invoice-compat']).sides[0];
    if (!side) throw new Error('missing-product');
    await expect(manualRoute(side, 0, false, new AbortController().signal)).rejects.toThrow(
      'manual-entry-required',
    );
  });
  it('reserves the whole priced context before accepting even a single inference', async () => {
    const d = diagnostic(['invoice-compat']),
      initial = d.sides[0];
    if (!initial) throw new Error('missing-product');
    const side = {
      ...initial,
      price: { date: '2026-12-03', input: 100, output: 100, cacheRead: 100, cacheWrite: 100 },
    };
    const controller = new AbortController(),
      ledger = { requests: 0, reservedTokens: 0, reservedUsd: 0 };
    const g = await gateway(side, 'invoice-compat', d.limits, ledger, null, controller);
    try {
      const res = await fetch(g.url + '/main/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + g.key },
        body: JSON.stringify({
          model: side.model,
          stream: true,
          messages: [{ role: 'user', content: 'fixture' }],
          tools: [{}],
        }),
      });
      expect(res.status).toBe(403);
      expect(ledger).toEqual({ requests: 0, reservedTokens: 0, reservedUsd: 0 });
      expect(g.stats().withheld).toBe(1);
    } finally {
      await g.close();
    }
  });
});

it('accepts a native peer proxy request only for the exact evaluator origin', async () => {
  const { request } = await import('node:http');
  const d = diagnostic(['invoice-compat']),
    old = d.sides[0];
  if (!old) throw new Error('missing-side');
  const g = await gateway(
    { ...old, product: 'codex' },
    'invoice-compat',
    d.limits,
    { requests: 0, reservedTokens: 0, reservedUsd: 0 },
    null,
    new AbortController(),
  );
  /** @param {string} target */
  const call = (target) =>
    new Promise(
      /** @param {(status:number|undefined)=>void} resolve */ (resolve, reject) => {
        const r = request(
          g.url,
          {
            method: 'POST',
            path: target,
            headers: { authorization: 'Bearer ' + g.key, 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            res.once('end', () => {
              resolve(res.statusCode);
            });
          },
        );
        r.on('error', reject);
        r.end(JSON.stringify({ model: old.model, input: 'synthetic task', stream: true }));
      },
    );
  try {
    expect(await call('http://example.invalid/peer/v1/responses')).toBe(404);
    expect(await call(g.url + '/peer/v1/responses')).toBe(200);
    expect(g.usage.main.requests).toBe(1);
  } finally {
    await g.close();
  }
});
