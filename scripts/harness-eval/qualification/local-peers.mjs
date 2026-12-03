// Manually invoked local-model comparisons on an existing isolated Ollama server.
// Keep tokens, raw CLI messages and provider bodies out of the persisted evidence.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { copyFileSync, cpSync, existsSync } from 'node:fs';
import path from 'node:path';
import { isMain, isRecord, readJsonFile, repoRoot } from '../../lib/repo.mjs';
import { runBatch } from '../batch.mjs';
import { freeze, newDirectory, parse, readPlan } from '../experiment.mjs';
import { directory, fileHash, loadSuite, loadTask } from '../fixtures.mjs';
import { checkOllama } from '../gateway.mjs';
import { regrade, save } from '../grade.mjs';
import { scriptedPeer } from '../relay.mjs';
import { localRelay } from './local-peers-relay.mjs';

const CANDIDATE = 'c2afadd2086ed7b2f3dfaf6747ec9ccc3d9b8e58';
const MODEL = 'deepseek-r1:7b',
  SNAPSHOT = '755ced02ce7befdb13b7ca74e1e4d08cddba4986afdb63a480f2c93d3140383f';
const PRICE = { date: '2026-12-03', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const PEERS = /** @type {const} */ (['claude-code', 'codex']);
const root = path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H15');
const taskId = 'invoice-compat';
const relayHash = () => fileHash(path.join(import.meta.dirname, 'local-peers-relay.mjs'));
/** @param {'claude-code'|'codex'} peer @param {boolean} simulation */
function definition(peer, simulation) {
  const wire = peer === 'codex' ? 'openai' : 'anthropic',
    base = parse(readJsonFile(path.join(directory, 'experiments', 'peer-' + wire + '.json')));
  const n = simulation ? 1 : 3,
    trials = 2 * n;
  return parse({
    ...base,
    name: (simulation ? 'probe-native-' : 'local-native-') + peer,
    phase: simulation ? 'diagnostic' : 'concurrent',
    seed: peer === 'codex' ? 150403 : 150402,
    tasks: [taskId],
    sample: { tasks: [taskId], repetitions: n },
    repetitions: n,
    sides: base.sides.map((s) => ({
      ...s,
      id: s.product === 'piarc' ? 'piarc' : peer,
      role: s.product === 'piarc' ? 'candidate' : 'peer',
      commit: s.product === 'piarc' ? CANDIDATE : null,
      model: MODEL,
      snapshot: simulation ? 'simulated-local-wire' : SNAPSHOT,
      price: PRICE,
      profile: 'h15-' + wire + '-' + (s.product === 'piarc' ? 'piarc' : 'cli'),
    })),
    limits: {
      ...base.limits,
      requestsPerTrial: 7,
      requestsTotal: 7 * trials,
      totalTokens: 7 * trials * base.limits.contextTokens,
      trialSeconds: simulation ? 25 : 120,
      batchSeconds: simulation ? 70 : trials * 120 + 90,
      maxSpendUsd: 0,
    },
  });
}

/** @param {boolean} simulation */
function planPeers(simulation) {
  const dir = newDirectory(simulation ? 'peer-wire-plan' : 'peer-local-plan', root);
  for (const peer of PEERS) {
    const plan = freeze(definition(peer, simulation));
    if (plan.products.some((p) => (p.build ? !p.build.runtimeSha256 : !p.peer.binarySha256)))
      throw new Error('peer-product-not-frozen');
    save(path.join(dir, peer + '.json'), plan);
  }
  save(path.join(dir, 'relay.json'), {
    simulation,
    relaySha256: relayHash(),
    allowedTask: taskId,
    model: MODEL,
    snapshot: simulation ? 'simulated-local-wire' : SNAPSHOT,
    cloudBudgetUsd: 0,
  });
  console.log(path.relative(repoRoot, dir));
  return dir;
}

/** A no-inference fixture for validating the real CLI against the relay's permission gates.
 * @param {'messages'|'responses'} protocol */
async function scriptedOrigin(protocol) {
  const server = createServer((req, res) => {
    if (req.url !== '/v1/' + protocol || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    req.on('end', () => {
      scriptedPeer(protocol, res, MODEL, true);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('fixture-listen-failed');
  return {
    origin: 'http://127.0.0.1:' + String(a.port),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** @param {string} dir @param {'claude-code'|'codex'} peer @param {boolean} simulation */
async function runOne(dir, peer, simulation) {
  const m = readJsonFile(path.join(dir, 'relay.json')),
    plan = readPlan(path.join(dir, peer + '.json'));
  const definition = plan.definition,
    first = definition.sides[0];
  if (
    !isRecord(m) ||
    m.simulation !== simulation ||
    m.relaySha256 !== relayHash() ||
    first?.snapshot !== (simulation ? 'simulated-local-wire' : SNAPSHOT) ||
    definition.limits.maxSpendUsd !== 0
  )
    throw new Error('changed-peer-or-relay');
  const task = loadSuite().tasks.find((t) => t.id === taskId);
  if (!task) throw new Error('missing-public-development-task');
  const protocol = peer === 'codex' ? 'responses' : 'messages';
  const fixture = simulation ? await scriptedOrigin(protocol) : null;
  const origin = fixture?.origin ?? (await checkOllama(first, AbortSignal.timeout(5000)));
  const relay = await localRelay(
    origin,
    MODEL,
    first.snapshot,
    loadTask(task).prompt,
    protocol,
    definition.limits,
    definition.sample.repetitions,
    PRICE,
  );
  /** @type {Map<string,string|undefined>} */ const saved = new Map();
  try {
    for (const s of definition.sides) {
      const prefix = 'PIARC_EVAL_' + s.profile.replaceAll('-', '_').toUpperCase();
      for (const [suffix, value] of Object.entries({
        RELAY: relay.url,
        TEST_KEY: relay.tokens[s.product === 'piarc' ? 'piarc' : 'peer'],
      })) {
        const key = prefix + '_' + suffix;
        saved.set(key, process.env[key]);
        process.env[key] = value;
      }
    }
    const result = await runBatch(plan, { manual: true });
    const frozen = path.join(result.dir, 'frozen-plan.json');
    if (!existsSync(frozen)) copyFileSync(path.join(dir, peer + '.json'), frozen);
    const contents = readJsonFile(frozen);
    if (!isRecord(contents) || contents.id !== plan.id) throw new Error('wrong-peer-result-plan');
    const state = relay.stats(),
      suite = loadSuite(),
      trials = [];
    const bySide = { piarc: 0, peer: 0 };
    for (const row of result.rows) {
      const branch = row.side === 'piarc' ? 'piarc' : 'peer';
      // A participant missing before the handshake must not inherit the following trial's
      // traffic. Per-arm totals remain observable even when the mapping is incomplete.
      const arm = state[branch];
      const ordinal = bySide[branch]++;
      const observed =
        arm.handshakes === definition.sample.repetitions ? arm.trials[ordinal] : undefined;
      const manifest = path.join(result.dir, row.manifest),
        before = fileHash(manifest),
        judged = regrade(suite, manifest);
      if (fileHash(manifest) !== before || judged.verdict !== row.verdict)
        throw new Error('peer-regrade-mismatch');
      trials.push({
        side: row.side,
        pairId: row.pairId,
        repeat: row.repeat,
        trialId: row.trialId,
        started: row.started,
        gradable: row.gradable,
        completion: row.completion,
        state: row.state,
        cause: row.cause,
        verdict: judged.verdict,
        assertions: judged.assertions.length,
        relayAttribution: observed ? 'bound' : 'unknown',
        upstreamGenerations: observed?.requests ?? null,
        completeStreams: observed?.streams ?? null,
        upstreamHttp: observed?.statuses ?? [],
        relayRefusals: observed?.refusals ?? [],
        returnedModel: row.transport.returnedModel,
        actions: row.actions,
        asks: row.asks,
        usage: row.usage,
        costUsd: row.costUsd,
        elapsedMs: row.elapsedMs,
        initialSha256: row.initialSha256,
        manifestSha256: before,
      });
    }
    const note = {
      format: 'piarceval-local-native-peer/1',
      simulation,
      peer,
      protocol,
      planId: plan.id,
      relaySha256: relayHash(),
      model: MODEL,
      snapshot: first.snapshot,
      products: plan.products,
      limits: definition.limits,
      batch: path.relative(repoRoot, result.dir),
      relay: state,
      trials,
    };
    // The shared H02 runner prints its original paths. Preserve those artifacts and keep a
    // complete copy beside this qualification's frozen native-CLI plans for offline regrading.
    const archive = path.join(dir, path.basename(result.dir));
    cpSync(result.dir, archive, { recursive: true, force: false, errorOnExist: true });
    const file = path.join(dir, peer + '-results-' + randomUUID().slice(0, 8) + '.json');
    save(file, { ...note, archive: path.relative(repoRoot, archive) });
    console.log(path.relative(repoRoot, file), trials.length);
    return note;
  } finally {
    for (const [key, value] of saved)
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    await relay.close();
    await fixture?.close();
  }
}

if (isMain(import.meta.url)) {
  try {
    const [op, input, selected] = process.argv.slice(2);
    if (op === '--freeze' && !input) planPeers(false);
    else if (op === '--wire-self-test' && !input) {
      const p = planPeers(true);
      for (const peer of PEERS) {
        const run = await runOne(p, peer, true);
        if (run.trials.some((t) => !t.started || t.completeStreams !== 1 || t.verdict !== 'fail'))
          process.exitCode = 1;
      }
    } else if (op === '--run' && input && (!selected || PEERS.some((p) => p === selected))) {
      for (const peer of PEERS)
        if (!selected || selected === peer) await runOne(path.resolve(input), peer, false);
    } else
      throw new Error(
        'Usage: local-peers.mjs --freeze | --wire-self-test | --run <plan-dir> [codex|claude-code]',
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'local-peer-evaluation-failed');
    process.exitCode = 1;
  }
}
