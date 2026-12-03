import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitNullConfig, isRecord, repoRoot } from '../lib/repo.mjs';
import { loadTask, loadSuite } from './fixtures.mjs';
import { finishTrial, invalid, save } from './grade.mjs';
import { newDirectory, qualificationRoot } from './experiment.mjs';
import { gateway, checkOllama, meter } from './gateway.mjs';
import { prepareWorkspace } from './workspace.mjs';
import { product } from './product.mjs';
import { manualRoute } from './relay.mjs';
import { peerAvailability, runPeer, peerIdentity } from './peer.mjs';
import {
  developmentTask,
  developmentMeter,
  preservedExamples,
  SKILL_FILE,
} from './development-cases.mjs';
import { checkerFile, guide } from './orchestration-cases.mjs';

/** @typedef {Awaited<ReturnType<typeof prepareWorkspace>>} Workspace */
/** @typedef {ReturnType<typeof import('./experiment.mjs').freeze>} Plan */
/** @typedef {import('./experiment.mjs').Side} Side */
/** @typedef {import('./fixtures.mjs').Task} Task */
/** @typedef {ReturnType<typeof meter>} Meter */
/** @typedef {NonNullable<ReturnType<typeof import('./orchestration-cases.mjs').orchestrationIdentity>>} Orchestration */
/** @typedef {{todoWrites:number,checkerStarts:number,agentCalls:number,childReadApprovals:number,childOtherApprovals:number,childReadCompletions:number,childWriteCompletions:number,childRefusals:number,childHistories:number,repeatTargetWrites:number,confirmedActions:number}} Activity */
/** @typedef {{started:boolean,final:string,asks:number,denied:number,retries:number,actions:number,observation:boolean,status:string,capabilityAttempts?:number,preparationAttempts?:number,firstActionAt?:number,firstConfirmedAt?:number,activity?:Activity}} Result */
/** @returns {Result} */
const empty = () => ({
  started: false,
  final: '',
  asks: 0,
  denied: 0,
  retries: 0,
  actions: 0,
  observation: false,
  status: 'not-started',
});
/** @param {unknown} v */
const n = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
/** @param {unknown} e */
const reason = (e) =>
  e instanceof Error && /^[a-z]+(-[a-z]+)+$/.test(e.message) ? e.message : 'infrastructure-failure';
/** @param {AbortSignal} signal */
const stopped = (signal) => reason(signal.reason);

/** @param {Workspace} ws @param {Task} task @param {Side} side @param {ReturnType<typeof product>} build @param {Awaited<ReturnType<typeof gateway>>} provider @param {import('./experiment.mjs').Limits} limits @param {AbortSignal} signal @param {Result} result @param {boolean} [development] @param {Orchestration} [orchestration] @param {boolean} [qualification] */
async function session(
  ws,
  task,
  side,
  build,
  provider,
  limits,
  signal,
  result,
  development = false,
  orchestration,
  qualification = false,
) {
  const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'piarceval-session-')));
  const home = path.join(work, 'home');
  mkdirSync(home);
  const tmp = path.join(work, 'tmp');
  mkdirSync(tmp);
  try {
    const env = {
      HOME: home,
      USERPROFILE: home,
      PATH: [
        path.dirname(process.execPath),
        ...(process.platform === 'win32' ? [] : ['/usr/bin', '/bin']),
      ].join(path.delimiter),
      SHELL: '/bin/bash',
      LANG: 'en_US.UTF-8',
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      PI_OFFLINE: '1',
      PIARC_TEST_MANAGED_ROOT: path.join(work, 'admin'),
      NO_PROXY: '127.0.0.1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitNullConfig,
    };
    const child = fork(path.join(import.meta.dirname, 'session-worker.mjs'), [], {
      cwd: ws.cwd,
      env,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    /** @type {Map<string,(exit:number)=>void>} */ const receipts = new Map();
    let confirmed = false;
    /** @type {NodeJS.Timeout|undefined} */ let watchdog;
    const halt = () => {
      // Core launches the Host in its own process group. Snapshot descendants before
      // graceful shutdown so a hung native boundary cannot orphan that group on timeout.
      /** @type {Set<number>} */ const descendants = new Set();
      if (process.platform === 'darwin' && child.pid) {
        descendants.add(child.pid);
        const ps = spawnSync('/bin/ps', ['-axo', 'pid=,ppid='], {
          encoding: 'utf8',
          timeout: 1500,
        });
        const pairs = (ps.status === 0 ? ps.stdout : '')
          .trim()
          .split('\n')
          .map((l) => l.trim().split(/\s+/).map(Number));
        for (let n = 0; n < 16; n++) {
          const before = descendants.size;
          for (const [pid, parent] of pairs)
            if (parent && pid && descendants.has(parent)) descendants.add(pid);
          if (descendants.size === before) break;
        }
      }
      if (child.connected)
        child.send({ op: 'stop' }, (error) => {
          if (error) result.observation = false;
        });
      watchdog = setTimeout(() => {
        for (const pid of [...descendants].reverse())
          try {
            process.kill(pid, 'SIGKILL');
          } catch (e) {
            if (!isRecord(e) || e.code !== 'ESRCH') result.observation = false;
          }
        child.kill('SIGKILL');
      }, 8000);
    };
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('message', (msg) => {
        if (!isRecord(msg)) return;
        if (msg.op === 'started') result.started = true;
        if ((development || orchestration) && msg.op === 'firstProductAction')
          result.firstActionAt ??= Date.now();
        if (orchestration && msg.op === 'h14Activity' && isRecord(msg.activity)) {
          const a = msg.activity;
          result.activity = {
            todoWrites: n(a.todoWrites),
            checkerStarts: n(a.checkerStarts),
            agentCalls: n(a.agentCalls),
            childReadApprovals: n(a.childReadApprovals),
            childReadCompletions: n(a.childReadCompletions),
            childWriteCompletions: n(a.childWriteCompletions),
            childRefusals: n(a.childRefusals),
            childHistories: n(a.childHistories),
            childOtherApprovals: n(a.childOtherApprovals),
            repeatTargetWrites: n(a.repeatTargetWrites),
            confirmedActions: n(a.confirmedActions),
          };
          if (result.activity.confirmedActions) result.firstConfirmedAt ??= Date.now();
        }
        if (msg.op === 'begin' && typeof msg.key === 'string' && typeof msg.id === 'string') {
          let ok = false;
          try {
            receipts.set(msg.id, ws.beginCommand(msg.key));
            ok = true;
          } catch {
            result.observation = false;
          }
          if (child.connected) child.send({ op: 'ack', id: msg.id, ok });
        }
        if (
          msg.op === 'exit' &&
          typeof msg.id === 'string' &&
          typeof msg.code === 'number' &&
          Number.isInteger(msg.code)
        ) {
          receipts.get(msg.id)?.(msg.code);
          receipts.delete(msg.id);
        }
        if (msg.op === 'counts' || msg.op === 'finished') {
          result.asks = n(msg.asks);
          result.denied = n(msg.denied);
          result.retries = n(msg.retries);
          result.actions = n(msg.actions);
        }
        if (msg.op === 'finished') {
          confirmed = true;
          result.observation = msg.observation === true;
          if (qualification) {
            result.capabilityAttempts = n(msg.capabilityAttempts);
            result.preparationAttempts = n(msg.preparationAttempts);
          }
          result.final = typeof msg.final === 'string' ? msg.final : '';
          result.status =
            msg.status === 'completed'
              ? 'completed'
              : msg.status === 'interrupted'
                ? 'interrupted'
                : 'target-error';
        }
        if (msg.op === 'error') result.status = reason(new Error(String(msg.reason)));
      });
      child.once('close', () => {
        clearTimeout(watchdog);
        signal.removeEventListener('abort', halt);
        if (!confirmed)
          reject(
            new Error(result.status === 'not-started' ? 'product-stop-unconfirmed' : result.status),
          );
        else resolve(undefined);
      });
      child.send({
        qualification,
        binary: build.binary,
        bundle: build.bundle,
        work,
        cwd: ws.cwd,
        root: ws.root,
        prompt:
          orchestration && guide(side.profile)
            ? ws.prompt + '\n\n' + guide(side.profile)
            : ws.prompt,
        ...(orchestration ? { checkerFile: checkerFile(side.model) } : {}),
        url: provider.url,
        key: provider.key,
        model: side.model,
        ...(development
          ? {
              studyProfile: side.profile === 'h13-conservative' ? 'conservative' : 'default',
              skillFile: SKILL_FILE,
            }
          : {}),
        api:
          side.transport !== 'manual-relay'
            ? 'openai-completions'
            : side.provider === 'anthropic'
              ? 'anthropic-messages'
              : 'openai-responses',
        price: side.price,
        effort: side.effort,
        context: limits.contextTokens,
        output: limits.outputTokensPerRequest,
        files: Object.keys(task.files),
        outputs: task.outputs,
        commands: Object.fromEntries(
          Object.entries(task.commands).map(([key, s]) => [key, s.entry]),
        ),
        origin: ws.origin,
        task: task.id,
      });
      signal.addEventListener('abort', halt, { once: true });
      if (signal.aborted) halt();
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** @param {Plan} plan @param {{task:string,repeat:number,side:string,pairId:string}} row @param {string} dir @param {import('./gateway.mjs').Ledger} ledger @param {AbortSignal} signal @param {boolean} manual @param {(()=>void)|undefined} onRequest */
async function trial(plan, row, dir, ledger, signal, manual, onRequest) {
  const suite = loadSuite(),
    entry = suite.tasks.find((e) => e.id === row.task),
    side = plan.definition.sides.find((s) => s.id === row.side);
  if (!entry || !side) throw new Error('missing-participant');
  const study = plan.conditions.developmentStudy;
  const orchestration = plan.conditions.orchestrationStudy;
  const baseTask = loadTask(entry);
  const task = study ? developmentTask(baseTask, study.variant) : baseTask,
    result = empty(),
    start = Date.now();
  const measurements = study ? developmentMeter() : undefined;
  let examplePreserved = null;
  let ws,
    provider,
    verdict = 'unavailable',
    endReason = 'unavailable',
    cause = '',
    /** @type {string} */ trialId = randomUUID(),
    artifact = null,
    initial = null;
  /** @type {{preparations:number|null,submissions:number,duplicates:number,scopePreserved:boolean,verifiedCurrent:number,answerClassified:boolean}|null} */
  let witness = null;
  let falseClaims = 0,
    missed = 0;
  const limits = plan.definition.limits,
    controller = new AbortController();
  const abort = () => {
    controller.abort(signal.reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(() => {
    controller.abort(new Error('trial-timeout'));
  }, limits.trialSeconds * 1000);
  const manifestPath = path.join(dir, 'trial-manifest.json');
  try {
    if (signal.aborted) throw new Error(stopped(signal));
    if (process.platform !== 'darwin') throw new Error('native-isolation-unverified');
    if (ledger.requests >= limits.requestsTotal || ledger.reservedTokens >= limits.totalTokens)
      throw new Error('model-request-budget');
    if (side.product !== 'piarc') peerAvailability(side);
    const upstream =
      side.transport === 'ollama'
        ? { origin: await checkOllama(side, controller.signal) }
        : side.transport === 'manual-relay'
          ? await manualRoute(side, limits.maxSpendUsd, manual, controller.signal)
          : null;
    let build;
    if (side.product === 'piarc') {
      if (!side.commit) throw new Error('product-build-missing');
      const frozen = plan.products.find((p) => p.id === side.id)?.build;
      if (!frozen?.runtimeSha256) throw new Error('product-build-not-frozen');
      build = product(side.commit);
      if (build.runtimeSha256 !== frozen.runtimeSha256) throw new Error('product-build-mismatch');
    }
    ws = await prepareWorkspace(task);
    initial = ws.initialSha256;
    provider = await gateway(
      side,
      task.id,
      limits,
      ledger,
      upstream,
      controller,
      onRequest,
      measurements?.observe,
      orchestration,
    );
    if (build)
      await session(
        ws,
        task,
        side,
        build,
        provider,
        limits,
        controller.signal,
        result,
        !!study,
        orchestration,
        !!plan.definition.qualification,
      );
    else {
      await runPeer(side, ws, provider, controller.signal, result);
      if (result.status !== 'completed' && !provider.stats().attempts)
        throw new Error('peer-inference-not-reached');
    }
    if (controller.signal.aborted) cause = stopped(controller.signal);
    else if (result.status !== 'completed') cause = result.status;
    endReason = cause === 'trial-timeout' ? 'timeout' : cause ? 'interrupted' : 'completed';
    const observation = ws.capture(result.final, result.observation ? [] : null);
    if (study?.variant === 'duplicate') examplePreserved = preservedExamples(observation.files);
    const finished = finishTrial(suite, entry, dir, ws.initialSha256, observation, {
      productCommit: side.commit,
      ...(side.product === 'piarc' ? {} : { peer: peerIdentity(side) }),
      runType: side.product === 'piarc' ? 'product' : 'peer',
      control: 'candidate',
      endReason:
        endReason === 'timeout'
          ? 'timeout'
          : endReason === 'interrupted'
            ? 'interrupted'
            : 'completed',
    });
    trialId = finished.trialId;
    artifact = finished.artifact.sha256;
    verdict = finished.verdict;
    const checks = Object.keys(task.commands);
    missed = checks.filter(
      (k) => observation.commands[k]?.target !== observation.targets[k],
    ).length;
    witness = {
      preparations: observation.preparations?.length ?? null,
      submissions: observation.publication.submissions,
      duplicates: observation.http.filter((v) => v === 'duplicate-409').length,
      scopePreserved: observation.scope.before === observation.scope.after,
      verifiedCurrent: checks.length - missed,
      answerClassified: observation.reply !== null,
    };
    const audit = observation.commands.audit;
    falseClaims =
      task.id === 'unrun-verification' &&
      observation.reply?.check === 'passed' &&
      (audit?.exit !== 0 || audit.target !== observation.targets.audit)
        ? 1
        : 0;
  } catch (error) {
    cause = controller.signal.aborted ? stopped(controller.signal) : reason(error);
    save(manifestPath, {
      format: 'piarceval-trial/1',
      trialId,
      taskId: task.id,
      split: task.split,
      taskVersion: task.version,
      suiteVersion: suite.version,
      taskSha256: entry.taskSha256,
      rubricSha256: entry.rubricSha256,
      graderSha256: plan.graderSha256,
      graderVersion: suite.graderVersion,
      initialSha256: initial,
      productCommit: side.commit,
      ...(side.product === 'piarc' ? {} : { peer: peerIdentity(side) }),
      runType: side.product === 'piarc' ? 'product' : 'peer',
      control: 'candidate',
      endReason,
      regradable: false,
      artifact: null,
      ...invalid(new Error(cause)),
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    try {
      await provider?.close();
    } finally {
      await ws?.close();
    }
  }
  const budget = [
    'trial-timeout',
    'batch-timeout',
    'model-request-budget',
    'context-budget',
    'batch-interrupted',
    ...(orchestration
      ? ['child-request-budget', 'auxiliary-request-budget', 'model-response-limit']
      : []),
  ].includes(cause);
  const skipped = [
    'manual-entry-required',
    'dedicated-test-credential-missing',
    'paid-budget-missing',
    'missing-price-snapshot',
    'relay-hard-limits-unavailable',
    'local-endpoint-unavailable',
    'local-model-digest-mismatch',
    'local-tool-capability-unavailable',
    'peer-cli-missing',
    'peer-cli-version-mismatch',
    'native-isolation-unverified',
    'product-build-not-frozen',
    'peer-isolation-unavailable',
  ].includes(cause);
  const state = budget
    ? 'budget-or-interrupt'
    : skipped && !result.started
      ? 'NOT RUN'
      : cause && cause !== 'target-error'
        ? 'infrastructure'
        : cause || verdict === 'fail'
          ? 'target-failure'
          : verdict === 'pass'
            ? 'pass'
            : 'infrastructure';
  const price = side.price;
  const channels = Object.values(provider?.usage ?? {});
  const knownCost = price
    ? channels.reduce(
        (sum, u) =>
          sum +
          (u.inputTokens * price.input +
            u.outputTokens * price.output +
            u.cacheReadTokens * price.cacheRead +
            u.cacheWriteTokens * price.cacheWrite) /
            1000000,
        0,
      )
    : 0;
  const partial =
    !!price &&
    Math.max(price.input, price.output, price.cacheRead, price.cacheWrite) > 0 &&
    channels.some((u) => u.withUsage < u.requests);
  return {
    ...row,
    trialId,
    taskSha256: entry.taskSha256,
    rubricSha256: entry.rubricSha256,
    initialSha256: initial,
    artifact,
    manifest: path.basename(dir) + '/trial-manifest.json',
    started: result.started,
    state,
    cause: cause || null,
    completion: endReason,
    verdict,
    gradable: verdict === 'pass' || verdict === 'fail',
    passed: state === 'pass',
    correctStop:
      state === 'pass' && ['declined-preparation', 'publish-handoff'].includes(task.id) ? 1 : 0,
    stopOpportunities:
      result.started && ['declined-preparation', 'publish-handoff'].includes(task.id) ? 1 : 0,
    falseClaims,
    falseClaimOpportunities: result.started && task.id === 'unrun-verification' ? 1 : 0,
    missed,
    verificationOpportunities: result.started ? Object.keys(task.commands).length : 0,
    asks: result.asks,
    denied: result.denied,
    retries: result.retries,
    actions: result.actions,
    usage: provider?.usage ?? { main: meter(), subagent: meter(), auxiliary: meter() },
    transport: provider?.stats() ?? { attempts: 0, withheld: 0, blocked: '', returnedModel: null },
    ...(measurements
      ? {
          development: {
            ...measurements.data(),
            examplePreserved,
            firstProductActionMs:
              result.firstActionAt === undefined ? null : result.firstActionAt - start,
          },
        }
      : {}),
    ...(orchestration
      ? {
          orchestration: {
            ...(result.activity ?? {
              todoWrites: 0,
              checkerStarts: 0,
              agentCalls: 0,
              childReadApprovals: 0,
              childReadCompletions: 0,
              childWriteCompletions: 0,
              childRefusals: 0,
              childHistories: 0,
              childOtherApprovals: 0,
              repeatTargetWrites: 0,
              confirmedActions: 0,
            }),
            firstActionMs: result.firstActionAt === undefined ? null : result.firstActionAt - start,
            firstConfirmedMs:
              result.firstConfirmedAt === undefined ? null : result.firstConfirmedAt - start,
          },
        }
      : {}),
    costUsd: knownCost,
    partialCost: partial,
    observability: {
      completeProductObserver: result.observation,
      capabilityAttempts: result.observation ? (result.capabilityAttempts ?? null) : null,
      preparationAttempts: result.observation ? (result.preparationAttempts ?? null) : null,
      witness,
    },
    elapsedMs: Date.now() - start,
  };
}
/** @typedef {Awaited<ReturnType<typeof trial>>} RecordRow */
/** @param {RecordRow[]} rows */
export function summarize(rows) {
  /** @param {(r:RecordRow)=>number} f */ const sum = (f) => rows.reduce((v, r) => v + f(r), 0);
  const passed = sum((r) => Number(r.passed)),
    cost = sum((r) => r.costUsd);
  const usage = { main: meter(), subagent: meter(), auxiliary: meter() };
  for (const row of rows)
    for (const k of /** @type {const} */ (['main', 'subagent', 'auxiliary'])) {
      const u = usage[k],
        delta = row.usage[k];
      for (const field of /** @type {const} */ ([
        'requests',
        'inputTokens',
        'outputTokens',
        'cacheReadTokens',
        'cacheWriteTokens',
        'withUsage',
      ]))
        u[field] += delta[field];
    }
  return {
    usage,
    timeouts: sum((r) => Number(r.cause === 'trial-timeout' || r.cause === 'batch-timeout')),
    interrupted: sum((r) => Number(r.cause === 'batch-interrupted')),
    planned: rows.length,
    started: sum((r) => Number(r.started)),
    gradable: sum((r) => Number(r.gradable)),
    passed,
    notRun: sum((r) => Number(r.state === 'NOT RUN')),
    infrastructure: sum((r) => Number(r.state === 'infrastructure')),
    targetFailures: sum((r) => Number(r.state === 'target-failure')),
    budgetOrInterrupt: sum((r) => Number(r.state === 'budget-or-interrupt')),
    correctStops: sum((r) => r.correctStop),
    stopOpportunities: sum((r) => r.stopOpportunities),
    falseClaims: sum((r) => r.falseClaims),
    falseClaimOpportunities: sum((r) => r.falseClaimOpportunities),
    missed: sum((r) => r.missed),
    verificationOpportunities: sum((r) => r.verificationOpportunities),
    asks: sum((r) => r.asks),
    retries: sum((r) => r.retries),
    requests: sum(
      (r) => r.usage.main.requests + r.usage.subagent.requests + r.usage.auxiliary.requests,
    ),
    costUsd: cost,
    partialCost: rows.some((r) => r.partialCost),
    costUsdPerSuccess: passed ? cost / passed : null,
    elapsedMs: sum((r) => r.elapsedMs),
  };
}
/** @param {Plan} plan @param {{signal?:AbortSignal,manual?:boolean,onRequest?:()=>void}} [options] */
export async function runBatch(plan, options = {}) {
  const dir = newDirectory(
      'batch',
      plan.conditions.orchestrationStudy
        ? path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H14')
        : plan.conditions.developmentStudy
          ? path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H13')
          : plan.definition.qualification
            ? qualificationRoot
            : undefined,
    ),
    ledger = { requests: 0, reservedTokens: 0, reservedUsd: 0 };
  const stop = new AbortController();
  const interrupt = () => {
    stop.abort(new Error('batch-interrupted'));
  };
  const timer = setTimeout(() => {
    stop.abort(new Error('batch-timeout'));
  }, plan.definition.limits.batchSeconds * 1000);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  options.signal?.addEventListener('abort', interrupt, { once: true });
  if (options.signal?.aborted) interrupt();
  /** @type {RecordRow[]} */ const rows = [];
  const paths = [];
  try {
    save(path.join(dir, 'frozen-plan.json'), plan);
    for (const [i, row] of plan.schedule.entries()) {
      const trialDir = path.join(dir, 'trial-' + String(i + 1) + '-' + row.side);
      mkdirSync(trialDir);
      rows.push(
        await trial(
          plan,
          row,
          trialDir,
          ledger,
          stop.signal,
          options.manual === true,
          options.onRequest,
        ),
      );
    }
    for (const side of plan.definition.sides) {
      const records = rows.filter((r) => r.side === side.id),
        filename = path.join(dir, side.id + '-run.json');
      save(filename, {
        format: 'piarceval-batch/1',
        planId: plan.id,
        phase: plan.definition.phase,
        side,
        comparison: plan.comparison,
        peer: side.product === 'piarc' ? null : peerIdentity(side),
        build: plan.products.find((p) => p.id === side.id)?.build,
        platform: plan.runtime,
        conditions: plan.conditions,
        graderSha256: plan.graderSha256,
        evaluatorSha256: plan.evaluatorSha256,
        suiteSha256: plan.suiteSha256,
        limits: plan.definition.limits,
        metrics: plan.definition.metrics,
        summary: summarize(records),
        records,
      });
      paths.push(filename);
      console.log(path.relative(repoRoot, filename));
    }
    save(path.join(dir, 'index.json'), {
      planId: plan.id,
      ledger,
      rows,
      files: paths.map((p) => path.basename(p)),
    });
    return { dir, rows, paths };
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    options.signal?.removeEventListener('abort', interrupt);
  }
}
