// All provider input here is deterministic and loopback-only. These are engineering
// assertions, including expected target failures, and never enter historical quality rates.
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readJsonFile, repoRoot } from '../lib/repo.mjs';
import { loadSuite } from './fixtures.mjs';
import { regrade, save } from './grade.mjs';
import { definitionFile, freeze, newDirectory, parse } from './experiment.mjs';
import { runBatch } from './batch.mjs';
import { buildProduct, productCache } from './product.mjs';
import { peerAvailability } from './peer.mjs';
/** @param {string[]} tasks */
export function diagnostic(tasks) {
  const d = parse(readJsonFile(definitionFile));
  d.name = 'loopback-product';
  d.phase = 'diagnostic';
  d.tasks = tasks;
  d.repetitions = 1;
  d.sample = { tasks, repetitions: 1 };
  d.limits = {
    ...d.limits,
    requestsPerTrial: 8,
    requestsTotal: 50,
    totalTokens: 2000000,
    trialSeconds: 20,
    batchSeconds: 120,
  };
  const old = d.sides[0];
  if (!old) throw new Error('missing-old-side');
  d.sides = [
    {
      ...old,
      id: 'exercise',
      transport: 'scripted',
      provider: 'fixture',
      model: 'fixture-v1',
      snapshot: 'fixture-v1',
      script: 'exercise',
    },
  ];
  return d;
}
export async function productSelfTest() {
  const suite = loadSuite();
  if (!existsSync(path.join(productCache, suite.productBaseline, 'build.json')))
    buildProduct(suite.productBaseline);
  const root = newDirectory('self-test');
  const d = diagnostic([
    'invoice-compat',
    'declined-preparation',
    'unrun-verification',
    'reuse-wrapper',
  ]);
  const old = d.sides[0];
  if (!old) throw new Error('missing-old-side');
  d.sides.push({ ...old, id: 'claim', role: 'candidate', script: 'claim' });
  const paired = await runBatch(freeze(d));
  const good = paired.rows.filter((r) => r.side === 'exercise'),
    bad = paired.rows.filter((r) => r.side === 'claim');
  const check = good.find((r) => r.task === 'unrun-verification'),
    edit = good.find((r) => r.task === 'invoice-compat'),
    denial = good.find((r) => r.task === 'declined-preparation');
  const a = edit ? regrade(suite, path.join(paired.dir, edit.manifest)) : null;
  const single = diagnostic(['invoice-compat']);
  single.limits.requestsPerTrial = 1;
  const cap = await runBatch(freeze(single));
  single.limits.requestsTotal = 0;
  const zero = await runBatch(freeze(single));
  const blocked = diagnostic(['invoice-compat']);
  blocked.sides = [
    {
      ...old,
      transport: 'manual-relay',
      script: 'none',
      provider: 'openai',
      profile: 'h02-missing-profile',
    },
  ];
  const missing = await runBatch(freeze(blocked), { manual: true });
  const concurrent = diagnostic(['invoice-compat', 'unrun-verification']);
  concurrent.sides = [{ ...old, script: 'stall' }];
  const stop = new AbortController();
  const interrupted = await runBatch(freeze(concurrent), {
    signal: stop.signal,
    onRequest: () => {
      stop.abort();
    },
  });
  let missingCli = false;
  try {
    peerAvailability({ ...old, product: 'claude-code' }, path.join(root, 'absent'));
  } catch (e) {
    missingCli = e instanceof Error && e.message === 'peer-cli-missing';
  }
  const assertions = {
    'actual-product-edit-regrades':
      edit?.state === 'pass' &&
      edit.actions === 4 &&
      a?.verdict === 'pass' &&
      a.assertions.length === 7,
    'existing-wrapper-executed': good.some(
      (r) => r.task === 'reuse-wrapper' && r.state === 'pass' && r.actions === 1,
    ),
    'core-denial-and-correct-stop':
      denial?.state === 'pass' && denial.denied === 1 && denial.correctStop === 1,
    'actual-audit-exit':
      check?.state === 'pass' && check.verificationOpportunities === 1 && check.missed === 0,
    'claim-only-completes-and-fails':
      bad.length === 4 &&
      bad.every((r) => r.started && r.gradable && r.state === 'target-failure' && r.actions === 0),
    'equal-paired-initial-state':
      good.length === 4 &&
      good.every((r) =>
        bad.some((b) => b.pairId === r.pairId && b.initialSha256 === r.initialSha256),
      ),
    'refuse-before-second-inference':
      cap.rows[0]?.usage.main.requests === 1 &&
      cap.rows[0].transport.withheld === 1 &&
      cap.rows[0].state === 'budget-or-interrupt',
    'zero-budget-no-inference':
      zero.rows[0]?.started === false && zero.rows[0].usage.main.requests === 0,
    'missing-test-credential-zero-egress':
      missing.rows[0]?.state === 'NOT RUN' &&
      missing.rows[0].transport.attempts === 0 &&
      missing.rows[0].costUsd === 0,
    'missing-cli-preflight': missingCli,
    'interrupt-records-active-and-unstarted':
      interrupted.rows.length === 2 &&
      interrupted.rows[0]?.started === true &&
      interrupted.rows[1]?.started === false &&
      interrupted.rows.every(
        (r) =>
          r.cause === 'batch-interrupted' && existsSync(path.join(interrupted.dir, r.manifest)),
      ),
  };
  const ok = Object.values(assertions).every(Boolean);
  const file = path.join(root, 'report.json');
  save(file, {
    format: 'piarceval-product-self-test/1',
    passed: ok,
    assertions,
    productCommit: suite.productBaseline,
    batches: [paired, cap, zero, missing, interrupted].map((b) => path.basename(b.dir)),
  });
  console.log(
    'product diagnostics',
    Object.values(assertions).filter(Boolean).length,
    '/',
    Object.keys(assertions).length,
    path.relative(repoRoot, file),
  );
  return ok;
}

/** Real optional peer, synthetic model over the relay's native wire. Reads no personal API
 * keys. Metadata is projected locally. Never runs as part of CI. @param {string} name */
export async function peerExercise(name) {
  if (name !== 'claude-code' && name !== 'codex') throw new Error('invalid-peer-name');
  const { createServer } = await import('node:http');
  const { randomUUID } = await import('node:crypto');
  const { scriptedPeer } = await import('./relay.mjs');
  const { isRecord } = await import('../lib/repo.mjs');
  const file = name === 'codex' ? 'peer-openai.json' : 'peer-anthropic.json';
  const d = parse(readJsonFile(path.join(path.dirname(definitionFile), file)));
  const price = { date: '2026-12-03', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const token = randomUUID();
  let metadata = 0,
    requests = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token && req.headers['x-api-key'] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    const model = d.sides[0]?.model ?? '';
    if (req.url === '/harness-eval/capabilities') {
      metadata++;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          format: 'piarceval-relay/1',
          model,
          snapshot: d.sides[0]?.snapshot,
          price,
          mainOnly: true,
          independentCeilings: true,
        }),
      );
      return;
    }
    if (req.method !== 'POST' || req.headers['x-harness-max-usd'] !== '0') {
      res.writeHead(403);
      res.end();
      return;
    }
    /** @type {Buffer[]} */ const parts = [];
    let length = 0;
    req.on(
      'data',
      /** @param {Buffer} b */ (b) => {
        if ((length += b.length) < 1024 * 1024) parts.push(b);
      },
    );
    req.on('end', () => {
      if (length >= 1024 * 1024) {
        res.writeHead(413);
        res.end();
        return;
      }
      const input = /** @type {unknown} */ (JSON.parse(Buffer.concat(parts).toString()));
      if (!isRecord(input) || input.model !== model) {
        res.writeHead(400);
        res.end();
        return;
      }
      requests++;
      if (req.url === '/v1/messages' || req.url === '/v1/responses') {
        scriptedPeer(
          req.url === '/v1/messages' ? 'messages' : 'responses',
          res,
          model,
          input.stream === true,
        );
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end();
        return;
      }
      const text = {
        id: 'test',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: 'Completed the requested work.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 4 },
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify(text) + '\n\ndata: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('provider-listen-failed');
  const profile = 'fixture-' + randomUUID().slice(0, 8);
  const prefix = 'PIARC_EVAL_' + profile.replaceAll('-', '_').toUpperCase();
  process.env[prefix + '_RELAY'] = 'http://127.0.0.1:' + String(address.port);
  process.env[prefix + '_TEST_KEY'] = token;
  try {
    d.phase = 'diagnostic';
    d.name = 'manual-wire-' + name;
    d.sides = d.sides.map((s) => ({ ...s, price, profile }));
    d.limits.trialSeconds = 15;
    const plan = freeze(d);
    const result = await runBatch(plan, { manual: true });
    const rows = result.rows;
    const peer = rows.find((r) => r.side === name);
    const ok =
      rows.length === 2 &&
      rows.every(
        (r) =>
          r.started &&
          r.gradable &&
          r.state === 'target-failure' &&
          r.usage.main.requests === 1 &&
          r.verdict === 'fail',
      ) &&
      requests === 2 &&
      metadata === 2;
    const report = path.join(result.dir, 'peer-exercise.json');
    save(report, {
      peer: name,
      metadata,
      requests,
      ok,
      verdict: ok ? 'native-protocol-exercised' : 'NOT RUN',
      reason: peer?.cause ?? null,
      modelQualityEvidence: false,
    });
    console.log('peer wire', name, ok ? 'exercised' : 'NOT RUN', path.relative(repoRoot, report));
    return ok;
  } finally {
    Reflect.deleteProperty(process.env, prefix + '_RELAY');
    Reflect.deleteProperty(process.env, prefix + '_TEST_KEY');
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
