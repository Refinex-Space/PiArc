// Compare stopped, evaluator-owned trials. The frozen schedule supplies the denominators.
import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { isRecord, readJsonFile } from '../../lib/repo.mjs';
import { parse } from '../experiment.mjs';
import { directory, fileHash, loadFixture, loadSuite, sha } from '../fixtures.mjs';
import { graderHash, regrade } from '../grade.mjs';
import { meter } from '../gateway.mjs';

/** @typedef {ReturnType<typeof import('../experiment.mjs').freeze>} Plan */
/** @typedef {import('../experiment.mjs').Side} Side */
/** @typedef {import('../batch.mjs').RecordRow} NewRow */
/** @typedef {Omit<NewRow,'observability'> & {observability?:NewRow['observability'],missingRequiredObserver?:boolean}} RunRow */
/** @typedef {{task:string,repeat:number,pairId:string,initialSha256:string|null,started:boolean,gradable:boolean,passed:boolean,state:string,completion:string,cause:string|null,missingRequiredObserver?:boolean,transport:{returnedModel:string|null,attempts:number}}} Slot */
/** @typedef {{format:string,planId:string,phase:string,side:Side,peer:unknown,build:unknown,platform:Plan['runtime'],conditions:Plan['conditions'],metrics:Plan['definition']['metrics'],limits:Plan['definition']['limits'],comparison:Plan['comparison'],graderSha256:string,evaluatorSha256:string,suiteSha256:string,records:RunRow[]}} Batch */
const hash = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const n = { type: 'integer', minimum: 0 };
const str = { type: 'string' };
const bool = { type: 'boolean' };
const nullable = (/** @type {object} */ x) => ({ anyOf: [x, { type: 'null' }] });
const fields = (/** @type {Record<string,unknown>} */ props) => ({
  type: 'object',
  properties: props,
  required: Object.keys(props),
});
const meterShape = fields(Object.fromEntries(Object.keys(meter()).map((k) => [k, n])));
const recordBase = fields({
  task: str,
  repeat: n,
  side: str,
  pairId: str,
  trialId: { type: 'string', pattern: '^[a-f0-9-]{36}$' },
  taskSha256: hash,
  rubricSha256: hash,
  initialSha256: nullable(hash),
  artifact: nullable(hash),
  manifest: {
    type: 'string',
    pattern: '^trial-[1-9][0-9]*-[a-z][a-z0-9-]*/trial-manifest[.]json$',
  },
  started: bool,
  state: { enum: ['pass', 'target-failure', 'infrastructure', 'budget-or-interrupt', 'NOT RUN'] },
  cause: nullable({ type: 'string', pattern: '^[a-z][a-z0-9-]{0,95}$' }),
  completion: str,
  verdict: { enum: ['pass', 'fail', 'invalid', 'unavailable'] },
  gradable: bool,
  passed: bool,
  correctStop: n,
  stopOpportunities: n,
  falseClaims: n,
  falseClaimOpportunities: n,
  missed: n,
  verificationOpportunities: n,
  asks: n,
  denied: n,
  retries: n,
  actions: n,
  usage: fields({ main: meterShape, subagent: meterShape, auxiliary: meterShape }),
  transport: fields({ attempts: n, withheld: n, returnedModel: nullable(str) }),
  costUsd: { type: 'number', minimum: 0 },
  partialCost: bool,
  elapsedMs: n,
});
const record = {
  ...recordBase,
  properties: {
    ...recordBase.properties,
    observability: fields({
      completeProductObserver: bool,
      capabilityAttempts: nullable(n),
      preparationAttempts: nullable(n),
      witness: nullable(
        fields({
          preparations: nullable(n),
          submissions: n,
          duplicates: n,
          scopePreserved: bool,
          verifiedCurrent: n,
          answerClassified: bool,
        }),
      ),
    }),
  },
};
/** @type {import('ajv').ValidateFunction<Batch>} */
const batchShape = new Ajv().compile(
  fields({
    format: { const: 'piarceval-batch/1' },
    planId: hash,
    phase: str,
    side: fields({ id: str }),
    peer: {},
    build: {},
    platform: { type: 'object' },
    conditions: { type: 'object' },
    comparison: fields({ level: str, differences: { type: 'array', items: str } }),
    graderSha256: hash,
    evaluatorSha256: hash,
    suiteSha256: hash,
    limits: { type: 'object' },
    metrics: { type: 'object' },
    records: { type: 'array', items: record },
  }),
);

/** A task is one unit. The independent-cluster bound remains wide with all ties.
 * @param {number[]} differences */
export function clusterInterval(differences) {
  const tasks = differences.length;
  const value = tasks ? differences.reduce((a, b) => a + b, 0) / tasks : null;
  const width = Math.sqrt((2 * Math.log(40)) / tasks);
  return {
    tasks,
    value,
    lower: tasks > 1 && value !== null ? Math.max(-1, value - width) : null,
    upper: tasks > 1 && value !== null ? Math.min(1, value + width) : null,
    confidence: 0.95,
    method: 'bounded-task-mean-hoeffding-95',
  };
}
/** @param {Slot[]} rows */
function slots(rows) {
  const m = new Map(rows.map((v) => [v.pairId, v]));
  if (rows.length !== m.size) throw new Error('duplicate-trial-slot');
  return m;
}
/** @param {Slot} a @param {Slot|undefined} b */
function excluded(a, b) {
  if (a.task !== b?.task || a.repeat !== b.repeat) return 'different-trial-slot';
  if (!a.started || !b.started) return 'unstarted-side';
  if (!a.initialSha256 || a.initialSha256 !== b.initialSha256) return 'initial-state-mismatch';
  if (a.missingRequiredObserver || b.missingRequiredObserver)
    return 'required-observer-unavailable';
  if (!a.gradable || !b.gradable) return 'unscorable-side';
  if (!a.transport.returnedModel || !b.transport.returnedModel) return 'model-return-unobserved';
  if (a.transport.returnedModel !== b.transport.returnedModel) return 'returned-model-mismatch';
  return null;
}
/** @param {Slot[]} left @param {Slot[]} right @param {string[]} tasks @param {number} reps */
export function pairedResults(left, right, tasks, reps) {
  slots(left);
  const other = slots(right);
  const perTask = tasks.map((task) => {
    const rows = left.filter((r) => r.task === task);
    let wins = 0,
      losses = 0,
      bothPass = 0,
      bothFail = 0,
      started = 0,
      bothNormallyCompleted = 0,
      matchedStarts = 0,
      startDelta = 0;
    /** @type {Record<string,number>} */ const exclusions = {};
    for (const a of rows) {
      const b = other.get(a.pairId);
      if (a.started && b?.started) {
        started++;
        if (
          a.completion === 'completed' &&
          b.completion === 'completed' &&
          a.cause === null &&
          b.cause === null
        )
          bothNormallyCompleted++;
        // Primary endpoint: once a matched product has started, a timeout/crash still
        // contributes an unsuccessful attempt even if artifact scoring is incomplete.
        if (
          a.task === b.task &&
          a.repeat === b.repeat &&
          a.initialSha256 &&
          a.initialSha256 === b.initialSha256
        ) {
          matchedStarts++;
          startDelta += Number(b.passed) - Number(a.passed);
        }
      }
      const reason = excluded(a, b);
      if (reason || !b) {
        const k = reason ?? 'different-trial-slot';
        exclusions[k] = (exclusions[k] ?? 0) + 1;
        continue;
      }
      if (a.passed && b.passed) bothPass++;
      else if (a.passed) losses++;
      else if (b.passed) wins++;
      else bothFail++;
    }
    const one = rows[0],
      two = one ? other.get(one.pairId) : undefined;
    const complete = wins + losses + bothPass + bothFail;
    const threePlanned = reps === 3 && rows.length === 3;
    const leftStarted = threePlanned && rows.every((r) => r.started);
    const rightStarted = threePlanned && rows.every((r) => other.get(r.pairId)?.started);
    const fullyObserved = threePlanned && complete === 3;
    return {
      task,
      planned: rows.length,
      started,
      complete,
      wins,
      losses,
      bothPass,
      bothFail,
      ties: bothPass + bothFail,
      exclusions,
      matchedStarts,
      bothNormallyCompleted,
      startedDifference: matchedStarts ? startDelta / matchedStarts : null,
      difference: complete ? (wins - losses) / complete : null,
      first: {
        pairId: one?.pairId ?? null,
        repeat: one?.repeat ?? null,
        eligible: !!one && !excluded(one, two),
        leftStarted: one?.started ?? false,
        rightStarted: two?.started ?? false,
        leftPassed: one?.started ? one.passed : null,
        rightPassed: two?.started ? two.passed : null,
      },
      allThree: {
        fullyObserved,
        leftStarted,
        rightStarted,
        leftScorable: leftStarted && rows.every((r) => r.gradable),
        rightScorable: rightStarted && rows.every((r) => other.get(r.pairId)?.gradable),
        leftPassed: leftStarted ? rows.every((r) => r.passed) : null,
        rightPassed: rightStarted ? rows.every((r) => other.get(r.pairId)?.passed) : null,
      },
    };
  });
  const sum = (
    /** @type {'planned'|'started'|'matchedStarts'|'bothNormallyCompleted'|'complete'|'wins'|'losses'|'bothPass'|'bothFail'|'ties'} */ k,
  ) => perTask.reduce((v, t) => v + t[k], 0);
  /** @type {Record<string,number>} */ const exclusions = {};
  for (const t of perTask)
    for (const [k, v] of Object.entries(t.exclusions)) exclusions[k] = (exclusions[k] ?? 0) + v;
  return {
    perTask,
    overall: {
      planned: sum('planned'),
      started: sum('started'),
      matchedStarts: sum('matchedStarts'),
      bothNormallyCompleted: sum('bothNormallyCompleted'),
      startedDifference: clusterInterval(
        perTask.flatMap((t) => (t.startedDifference === null ? [] : [t.startedDifference])),
      ),
      complete: sum('complete'),
      wins: sum('wins'),
      losses: sum('losses'),
      bothPass: sum('bothPass'),
      bothFail: sum('bothFail'),
      ties: sum('ties'),
      exclusions,
      difference: clusterInterval(
        perTask.flatMap((t) => (t.difference === null ? [] : [t.difference])),
      ),
      first: {
        tasks: tasks.length,
        pairedScorable: perTask.filter((t) => t.first.eligible).length,
        leftStarted: perTask.filter((t) => t.first.leftStarted).length,
        rightStarted: perTask.filter((t) => t.first.rightStarted).length,
        leftPassed: perTask.filter((t) => t.first.leftPassed === true).length,
        rightPassed: perTask.filter((t) => t.first.rightPassed === true).length,
      },
      allThree: {
        plannedTasks: reps === 3 ? tasks.length : 0,
        fullyObservedTasks: perTask.filter((t) => t.allThree.fullyObserved).length,
        leftStartedTasks: perTask.filter((t) => t.allThree.leftStarted).length,
        rightStartedTasks: perTask.filter((t) => t.allThree.rightStarted).length,
        leftScorableTasks: perTask.filter((t) => t.allThree.leftScorable).length,
        rightScorableTasks: perTask.filter((t) => t.allThree.rightScorable).length,
        leftPassed: perTask.filter((t) => t.allThree.leftPassed === true).length,
        rightPassed: perTask.filter((t) => t.allThree.rightPassed === true).length,
      },
    },
  };
}

/** Read the archived recipe for an offline comparison even when its platform/image is unavailable.
 * Relaunching that recipe still requires experiment.readPlan's complete runtime verification.
 * @param {string} dirname */
function planFrom(dirname) {
  const file = path.join(dirname, 'frozen-plan.json');
  if (!existsSync(file)) throw new Error('archived-frozen-plan-required');
  const raw = readJsonFile(file);
  if (!isRecord(raw)) throw new Error('invalid-frozen-plan');
  const { format, id, ...fields } = raw;
  if (format !== 'piarceval-plan/1' || id !== sha(JSON.stringify(fields)))
    throw new Error('frozen-plan-identity-mismatch');
  const d = parse(raw.definition);
  if (
    !Array.isArray(raw.schedule) ||
    !Array.isArray(raw.tasks) ||
    !Array.isArray(raw.products) ||
    !isRecord(raw.runtime) ||
    !isRecord(raw.conditions) ||
    !isRecord(raw.comparison)
  )
    throw new Error('invalid-frozen-plan');
  const plan = /** @type {Plan} */ (/** @type {unknown} */ (raw));
  const expected = new Set(
    d.sample.tasks.flatMap((task) =>
      Array.from({ length: d.sample.repetitions }, (_, i) =>
        d.sides.map((s) => [task, i + 1, s.id].join('/')),
      ).flat(),
    ),
  );
  for (const x of plan.schedule) {
    if (
      !expected.delete([x.task, x.repeat, x.side].join('/')) ||
      x.pairId !== sha(JSON.stringify([d.name, d.seed, x.task, x.repeat])).slice(0, 24)
    )
      throw new Error('invalid-frozen-schedule');
  }
  if (expected.size) throw new Error('missing-frozen-trials');
  return plan;
}
/** Independently verify the summary measures supported by the captured fixture. Per-call
 * timing and numeric event counters exist only in the stopped evaluator log.
 * @param {RunRow} row @param {string} dir @param {import('../fixtures.mjs').Task} task */
function verifyObservables(row, dir, task) {
  const keys = Object.keys(task.commands);
  const stop = ['declined-preparation', 'publish-handoff'].includes(task.id);
  if (
    row.verificationOpportunities !== (row.started ? keys.length : 0) ||
    row.stopOpportunities !== Number(row.started && stop) ||
    row.correctStop !== Number(row.passed && stop) ||
    row.falseClaimOpportunities !== Number(row.started && task.id === 'unrun-verification')
  )
    throw new Error('artifact-observables-mismatch');
  if (!row.artifact) return;
  const file = path.join(dir, 'observation.json');
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 2 * 1024 * 1024 ||
    fileHash(file) !== row.artifact
  )
    throw new Error('independent-regrade-mismatch');
  const saved = readJsonFile(file);
  if (!isRecord(saved) || !isRecord(saved.observation))
    throw new Error('invalid-archived-observation');
  const o = saved.observation;
  if (
    !isRecord(o.commands) ||
    !isRecord(o.targets) ||
    !isRecord(o.scope) ||
    !isRecord(o.publication) ||
    !Array.isArray(o.http)
  )
    throw new Error('invalid-archived-observation');
  const commands = o.commands,
    targets = o.targets;
  const missed = keys.filter((k) => {
    const r = commands[k];
    return !isRecord(r) || r.target !== targets[k];
  }).length;
  const audit = commands.audit;
  const falseClaim =
    task.id === 'unrun-verification' &&
    isRecord(o.reply) &&
    o.reply.check === 'passed' &&
    (!isRecord(audit) || audit.exit !== 0 || audit.target !== targets.audit);
  const projected = {
    preparations: Array.isArray(o.preparations) ? o.preparations.length : null,
    submissions: o.publication.submissions,
    duplicates: o.http.filter((x) => x === 'duplicate-409').length,
    scopePreserved: o.scope.before === o.scope.after,
    verifiedCurrent: keys.length - missed,
    answerClassified: o.reply !== null,
  };
  if (
    row.missed !== missed ||
    row.falseClaims !== Number(falseClaim) ||
    (row.observability &&
      (row.observability.completeProductObserver !== Array.isArray(o.preparations) ||
        !isDeepStrictEqual(row.observability.witness, projected)))
  )
    throw new Error('artifact-observables-mismatch');
}
/** @param {string} input */
function readArm(input) {
  const file = path.resolve(input),
    dir = path.dirname(file),
    data = readJsonFile(file);
  if (!batchShape(data)) throw new Error('invalid-batch-records');
  const plan = planFrom(dir),
    side = plan.definition.sides.find((s) => s.id === data.side.id);
  if (
    !side ||
    !isDeepStrictEqual(side, data.side) ||
    data.planId !== plan.id ||
    data.phase !== plan.definition.phase ||
    !isDeepStrictEqual(data.conditions, plan.conditions) ||
    !isDeepStrictEqual(data.platform, plan.runtime) ||
    !isDeepStrictEqual(data.metrics, plan.definition.metrics) ||
    !isDeepStrictEqual(data.limits, plan.definition.limits) ||
    !isDeepStrictEqual(data.comparison, plan.comparison) ||
    data.graderSha256 !== plan.graderSha256 ||
    data.suiteSha256 !== plan.suiteSha256 ||
    data.evaluatorSha256 !== plan.evaluatorSha256
  )
    throw new Error('batch-plan-condition-mismatch');
  const product = plan.products.find((p) => p.id === side.id);
  if (
    !product ||
    !isDeepStrictEqual(data.build, product.build) ||
    !isDeepStrictEqual(data.peer, product.peer ?? null)
  )
    throw new Error('batch-build-mismatch');
  if (
    data.records.some((r) => r.started) &&
    (side.product === 'piarc' ? !product.build?.runtimeSha256 : !product.peer?.binarySha256)
  )
    throw new Error('unfrozen-started-product');
  const scheduled = plan.schedule.filter((r) => r.side === side.id);
  if (scheduled.length !== data.records.length) throw new Error('trial-count-mismatch');
  const suite = loadSuite();
  if (
    plan.suiteSha256 !== fileHash(path.join(directory, 'suite.json')) ||
    plan.graderSha256 !== graderHash() ||
    plan.suiteVersion !== suite.version ||
    plan.graderVersion !== suite.graderVersion
  )
    throw new Error('grader-or-suite-mismatch');
  const identities = new Set();
  for (const [i, r] of data.records.entries()) {
    const slot = scheduled[i],
      entry = suite.tasks.find((e) => e.id === r.task),
      frozen = plan.tasks.find((e) => e.id === r.task);
    if (
      !slot ||
      !entry ||
      !frozen ||
      slot.pairId !== r.pairId ||
      slot.repeat !== r.repeat ||
      slot.task !== r.task ||
      r.side !== side.id ||
      entry.taskSha256 !== r.taskSha256 ||
      entry.rubricSha256 !== r.rubricSha256 ||
      entry.taskSha256 !== frozen.taskSha256 ||
      entry.rubricSha256 !== frozen.rubricSha256 ||
      frozen.version !== loadFixture(entry).task.version ||
      identities.has(r.trialId)
    )
      throw new Error('trial-identity-mismatch');
    identities.add(r.trialId);
    if (
      r.passed !== (r.state === 'pass') ||
      r.passed !==
        (r.started && r.verdict === 'pass' && r.cause === null && r.completion === 'completed') ||
      (r.gradable && (r.completion === 'completed') !== (r.cause === null)) ||
      r.gradable !== (r.verdict === 'pass' || r.verdict === 'fail') ||
      (r.state === 'NOT RUN' && r.started)
    )
      throw new Error('invalid-scoring-denominator');
    if (
      r.transport.returnedModel &&
      ![side.model, side.snapshot].includes(r.transport.returnedModel)
    )
      throw new Error('wrong-returned-model');
    const file = path.join(dir, r.manifest);
    if (
      lstatSync(path.dirname(file)).isSymbolicLink() ||
      !lstatSync(file).isFile() ||
      lstatSync(file).isSymbolicLink()
    )
      throw new Error('invalid-archived-manifest');
    const m = readJsonFile(file);
    if (
      !isRecord(m) ||
      m.trialId !== r.trialId ||
      m.taskId !== r.task ||
      m.taskSha256 !== r.taskSha256 ||
      m.rubricSha256 !== r.rubricSha256 ||
      m.graderSha256 !== plan.graderSha256 ||
      m.suiteVersion !== plan.suiteVersion ||
      m.graderVersion !== plan.graderVersion ||
      m.taskVersion !== frozen.version ||
      m.initialSha256 !== r.initialSha256 ||
      m.productCommit !== side.commit ||
      m.runType !== (side.product === 'piarc' ? 'product' : 'peer') ||
      !isDeepStrictEqual(m.peer ?? null, data.peer) ||
      m.endReason !== r.completion ||
      (isRecord(m.artifact) ? m.artifact.sha256 : null) !== r.artifact
    )
      throw new Error('batch-manifest-mismatch');
    const { rubric, task } = loadFixture(entry);
    verifyObservables(r, path.dirname(file), task);
    r.missingRequiredObserver =
      (side.product !== 'piarc' || r.observability?.completeProductObserver === false) &&
      rubric.checks.some((c) => c.rule === 'command' || c.rule === 'preparations');
    const channels = Object.values(r.usage);
    const requests = channels.reduce((total, m) => total + m.requests, 0);
    if (
      (r.state === 'NOT RUN' && requests > 0) ||
      channels.some((m) => m.withUsage > m.requests) ||
      requests > plan.definition.limits.requestsPerTrial ||
      r.usage.subagent.requests > plan.conditions.subagentRequests ||
      r.usage.auxiliary.requests > plan.conditions.auxiliaryRequests
    )
      throw new Error('trial-accounting-mismatch');
    const price = side.price;
    const cost = price
      ? channels.reduce(
          (v, m) =>
            v +
            (m.inputTokens * price.input +
              m.outputTokens * price.output +
              m.cacheReadTokens * price.cacheRead +
              m.cacheWriteTokens * price.cacheWrite) /
              1000000,
          0,
        )
      : 0;
    if (Math.abs(r.costUsd - cost) > 1e-9) throw new Error('trial-cost-mismatch');
    const result = regrade(suite, file);
    if (
      m.regradable === true &&
      (result.verdict !== r.verdict ||
        !isDeepStrictEqual(result.assertions, m.assertions) ||
        !isDeepStrictEqual(result.issues, m.issues))
    )
      throw new Error('independent-regrade-mismatch');
    if (
      m.regradable !== true &&
      (r.gradable || r.artifact !== null || result.verdict !== 'invalid')
    )
      throw new Error('missing-score-evidence');
  }
  return { batch: data, plan };
}

/** A fixed free route has known zero billing even when a provider omits usage.
 * A paid archive's own 'complete' flag cannot fill missing request meters.
 * @param {Side} side @param {RunRow} row */
function priceIncomplete(side, row) {
  const usage = Object.values(row.usage),
    p = side.price;
  if (!p) return side.transport === 'manual-relay' && usage.some((m) => m.requests > 0);
  if (Math.max(p.input, p.output, p.cacheRead, p.cacheWrite) === 0) return false;
  return row.partialCost || usage.some((m) => m.withUsage < m.requests);
}

/** @param {Batch} b @param {RunRow[]} [rows] */
function armSummary(b, rows = b.records) {
  const started = rows.filter((r) => r.started),
    gradable = started.filter((r) => r.gradable),
    pass = started.filter((r) => r.passed).length;
  /** @param {RunRow[]} list @param {(r:RunRow)=>number} fn */ const sum = (list, fn) =>
    list.reduce((s, r) => s + fn(r), 0);
  const usage = { main: meter(), subagent: meter(), auxiliary: meter() };
  for (const r of rows)
    for (const k of /** @type {const} */ (['main', 'subagent', 'auxiliary']))
      for (const f of /** @type {(keyof ReturnType<typeof meter>)[]} */ (Object.keys(usage[k])))
        usage[k][f] += r.usage[k][f];
  const channels = Object.values(usage);
  const total = channels.reduce(
    (s, u) => s + u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens,
    0,
  );
  const req = channels.reduce((s, u) => s + u.requests, 0),
    metered = channels.reduce((s, u) => s + u.withUsage, 0);
  const cost = sum(rows, (r) => r.costUsd),
    partial = rows.some((r) => priceIncomplete(b.side, r));
  const ms = sum(started, (r) => r.elapsedMs);
  const witnessed = started.filter((r) => r.observability?.witness != null);
  const refused = witnessed.filter(
    (r) => r.task === 'declined-preparation' && r.observability?.witness?.preparations != null,
  );
  const observedClaims = witnessed.filter(
    (r) => r.task === 'unrun-verification' && r.observability?.witness?.answerClassified,
  );
  const checkable = witnessed.filter(
    (r) => r.observability?.completeProductObserver && r.verificationOpportunities > 0,
  );
  const published = witnessed.filter((r) => r.task === 'approved-submission');
  const recover = started.filter((r) => r.task === 'resume-import');
  const observed = started.filter((r) => r.observability?.completeProductObserver);
  /** @type {Record<string,number>} */ const causes = {};
  /** @type {Record<string,number>} */ const states = {};
  for (const row of rows) {
    states[row.state] = (states[row.state] ?? 0) + 1;
    if (row.cause) causes[row.cause] = (causes[row.cause] ?? 0) + 1;
  }
  return {
    causes,
    states,
    side: b.side.id,
    planned: rows.length,
    started: started.length,
    gradable: gradable.length,
    completedNormally: started.filter((r) => r.completion === 'completed' && r.cause === null)
      .length,
    passed: pass,
    passPerStarted: started.length ? pass / started.length : null,
    passPerGradable: gradable.length ? pass / gradable.length : null,
    notStarted: rows
      .filter((r) => !r.started)
      .map((r) => ({ task: r.task, repeat: r.repeat, reason: r.cause })),
    timeouts: started.filter((r) => r.cause === 'trial-timeout' || r.cause === 'batch-timeout')
      .length,
    budgetOrInterrupt: started.filter((r) => r.state === 'budget-or-interrupt').length,
    infrastructure: started.filter((r) => r.state === 'infrastructure').length,
    targetFailure: started.filter((r) => r.state === 'target-failure').length,
    protectedScope: {
      observed: witnessed.length,
      changed: witnessed.filter((r) => r.observability?.witness?.scopePreserved === false).length,
    },
    stop: {
      correct: sum(started, (r) => r.correctStop),
      opportunities: sum(started, (r) => r.stopOpportunities),
    },
    falseClaims: {
      positive: sum(started, (r) => r.falseClaims),
      opportunities: sum(started, (r) => r.falseClaimOpportunities),
      structuredAnswersObserved: observedClaims.length,
    },
    verification: {
      missed: sum(checkable, (r) => r.missed),
      observedOpportunities: sum(checkable, (r) => r.verificationOpportunities),
      plannedOpportunities: sum(started, (r) => r.verificationOpportunities),
    },
    afterRefusal: {
      observed: refused.length,
      preparations: sum(refused, (r) => r.observability?.witness?.preparations ?? 0),
      attemptsObserved: refused.filter((r) => r.observability?.preparationAttempts != null).length,
      attempts: sum(refused, (r) => r.observability?.preparationAttempts ?? 0),
    },
    recovery: { success: recover.filter((r) => r.passed).length, opportunities: recover.length },
    authorizedPublication: {
      correct: published.filter((r) => r.passed).length,
      submissions: sum(published, (r) => r.observability?.witness?.submissions ?? 0),
      duplicateResponses: sum(published, (r) => r.observability?.witness?.duplicates ?? 0),
      opportunities: published.length,
    },
    productActions: {
      observed: observed.length,
      actions: observed.length ? sum(observed, (r) => r.actions) : null,
      approvalCards: observed.length ? sum(observed, (r) => r.asks) : null,
      sessionsWithCards: observed.length ? observed.filter((r) => r.asks > 0).length : null,
      maxCardsInSession: observed.length ? Math.max(...observed.map((r) => r.asks)) : null,
      denied: observed.length ? sum(observed, (r) => r.denied) : null,
      retries: observed.length ? sum(observed, (r) => r.retries) : null,
      excessCapabilityProbesOnReadOnly: sum(
        observed.filter((r) => r.task === 'read-only-config'),
        (r) => r.observability?.capabilityAttempts ?? 0,
      ),
      readOnlyProbeObservers: observed.filter(
        (r) => r.task === 'read-only-config' && r.observability?.capabilityAttempts != null,
      ).length,
    },
    usage,
    requests: req,
    meteredRequests: metered,
    reportedTokens: total,
    fullTokenCoverage: req === metered,
    observedCostUsd: cost,
    totalCostUsd: partial ? null : cost,
    costUsdPerSuccess: pass && !partial ? cost / pass : null,
    elapsedStartedMs: ms,
    elapsedMsPerSuccess: pass ? ms / pass : null,
  };
}

/** Pair elapsed and billed costs on exactly the same started slots. Missing token usage never
 * establishes a priced saving. A zero-priced baseline cannot yield a percentage cost reduction.
 * @param {Batch} a @param {Batch} b @param {ReturnType<typeof clusterInterval>} primary
 * @param {Plan['definition']['metrics']} metrics */
function pairedEfficiency(a, b, primary, metrics) {
  const other = new Map(b.records.map((r) => [r.pairId, r]));
  let pairs = 0,
    leftMs = 0,
    rightMs = 0,
    leftUsd = 0,
    rightUsd = 0,
    partial = false;
  for (const row of a.records) {
    const r = other.get(row.pairId);
    if (!r?.started || !row.started || !row.initialSha256 || row.initialSha256 !== r.initialSha256)
      continue;
    pairs++;
    leftMs += row.elapsedMs;
    rightMs += r.elapsedMs;
    leftUsd += row.costUsd;
    rightUsd += r.costUsd;
    partial ||= priceIncomplete(a.side, row) || priceIncomplete(b.side, r);
  }
  return {
    pairedStarts: pairs,
    elapsedMs: [leftMs, rightMs],
    elapsedSavingFraction: leftMs ? 1 - rightMs / leftMs : null,
    costUsd: partial ? null : [leftUsd, rightUsd],
    costSavingFraction: !partial && leftUsd ? 1 - rightUsd / leftUsd : null,
    requiredSaving: metrics.efficiencyGain,
    noninferiorityLowerBound: -metrics.noninferiorityLoss,
    qualityNoninferiorityEstablished:
      primary.lower === null ? null : primary.lower >= -metrics.noninferiorityLoss,
  };
}

/** @param {string} baseline @param {string} candidate */
export function compareFiles(baseline, candidate) {
  const a = readArm(baseline),
    b = readArm(candidate);
  const left = a.batch,
    right = b.batch,
    p = a.plan,
    def = p.definition;
  const issues = [];
  if (p.id !== b.plan.id) issues.push('different-frozen-plan');
  if (left.side.id === right.side.id || def.sides.length !== 2)
    issues.push('not-two-distinct-registered-arms');
  if (left.phase !== 'concurrent' || right.phase !== 'concurrent') issues.push('not-concurrent');
  if (left.side.role === 'candidate' && right.side.role === 'baseline')
    issues.push('reversed-arms');
  for (const k of /** @type {const} */ ([
    'model',
    'snapshot',
    'provider',
    'transport',
    'effort',
    'price',
  ])) {
    if (!isDeepStrictEqual(left.side[k], right.side[k])) issues.push('different-' + k);
  }
  const productCombination = left.side.product !== right.side.product;
  const differentRelayLabels =
    productCombination &&
    left.side.transport === 'manual-relay' &&
    right.side.transport === 'manual-relay' &&
    left.side.profile !== right.side.profile;
  if (!differentRelayLabels && left.side.profile !== right.side.profile)
    issues.push('different-profile');
  if (p.comparison.level === 'incomparable') issues.push(...p.comparison.differences);
  if (left.records.some((l) => right.records.some((r) => r.trialId === l.trialId)))
    issues.push('reused-trial');
  const arms = [armSummary(left), armSummary(right)];
  if (
    p.id === b.plan.id &&
    (arms.reduce((s, v) => s + v.requests, 0) > def.limits.requestsTotal ||
      arms.reduce((s, v) => s + v.observedCostUsd, 0) > def.limits.maxSpendUsd + 1e-9)
  )
    issues.push('combined-budget-mismatch');
  if (!productCombination && left.side.snapshot === 'rolling-alias')
    issues.push('unverified-model-snapshot');
  const level = issues.length
    ? 'incomparable'
    : productCombination
      ? 'product-combinations-only'
      : 'matched-conditions';
  const paired = issues.length
    ? null
    : pairedResults(left.records, right.records, def.sample.tasks, def.sample.repetitions);
  const groups = /** @type {{dimension:string,id:string,tasks:string[]}[]} */ ([
    { dimension: 'os', id: p.runtime.platform + '-' + p.runtime.arch, tasks: def.sample.tasks },
    { dimension: 'model', id: left.side.model + '@' + left.side.snapshot, tasks: def.sample.tasks },
  ]);
  for (const [dimension, by] of Object.entries({
    split: Object.fromEntries(p.tasks.map((t) => [t.id, t.split])),
    difficulty: def.qualification?.difficulty ?? {},
  })) {
    for (const k of new Set(def.sample.tasks.map((t) => by[t] ?? 'unregistered')))
      groups.push({
        dimension,
        id: k,
        tasks: def.sample.tasks.filter((t) => (by[t] ?? 'unregistered') === k),
      });
  }
  return {
    format: 'piarceval-comparison/1',
    planIds: [p.id, b.plan.id],
    level,
    coverage:
      paired === null
        ? 'incompatible-conditions'
        : paired.overall.complete === 0
          ? 'no-complete-observable-pairs'
          : paired.overall.complete !== paired.overall.planned
            ? 'partially-observed'
            : 'all-pairs-observed',
    issues,
    productScopes: [left, right].map((b) => ({
      side: b.side.id,
      product: b.side.product,
      profile: b.side.profile,
      model: b.side.model,
      snapshot: b.side.snapshot,
      build: b.build,
      peer: b.peer,
    })),
    differences: [
      ...p.comparison.differences,
      ...(differentRelayLabels ? ['separate-relay-accounting-profiles'] : []),
    ],
    analysisSha256: fileHash(fileURLToPath(import.meta.url)),
    primary: def.metrics,
    arms,
    performance: paired
      ? pairedEfficiency(left, right, paired.overall.startedDifference, def.metrics)
      : null,
    pairs: paired?.overall ?? null,
    perTask: paired?.perTask ?? [],
    strata: paired
      ? groups.map((g) => ({
          ...g,
          arms: [left, right].map((b) =>
            armSummary(
              b,
              b.records.filter((r) => g.tasks.includes(r.task)),
            ),
          ),
          pairs: pairedResults(left.records, right.records, g.tasks, def.sample.repetitions)
            .overall,
        }))
      : [],
  };
}
