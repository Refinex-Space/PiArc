// A frozen plan commits to inputs, exact runtime, comparison policy and interleaved schedule.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ajv } from 'ajv';
import { isRecord, readJsonFile, repoRoot } from '../lib/repo.mjs';
import { array, closed, directory, fileHash, loadFixture, loadSuite, sha } from './fixtures.mjs';
import { graderHash, save } from './grade.mjs';
import { peerIdentity } from './peer.mjs';
import { product, productCache, sourceIdentity } from './product.mjs';
import { studies, studyIdentity } from './development-cases.mjs';
import { orchestrationIdentity } from './orchestration-cases.mjs';

export const outputRoot = path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H02');
export const qualificationRoot = path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H15');
export const definitionFile = path.join(directory, 'experiments', 'baseline.json');
const slug = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,47}$' };
const model = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$' };
const commit = { type: 'string', pattern: '^[a-f0-9]{40}$' };
const version = { type: 'string', pattern: '^[0-9]+[.][0-9]+[.][0-9]+$' };
/** @param {number} max @param {number} [min] */
const int = (max, min = 1) => ({ type: 'integer', minimum: min, maximum: max });
/** @typedef {{id:string,role:'baseline'|'candidate'|'peer',product:'piarc'|'claude-code'|'codex',commit:string|null,cliVersion:string|null,provider:string,transport:'scripted'|'ollama'|'manual-relay',model:string,snapshot:string,effort:string,profile:string,script:'none'|'exercise'|'claim'|'stall',price?:{date:string,input:number,output:number,cacheRead:number,cacheWrite:number}}} Side */
/** @typedef {{requestsPerTrial:number,requestsTotal:number,contextTokens:number,outputTokensPerRequest:number,totalTokens:number,trialSeconds:number,batchSeconds:number,maxSpendUsd:number}} Limits */
/** @typedef {{difficulty:Record<string,string>,clusterInterval:string,firstAttempt:string,missingPairs:string,componentCommits:Record<string,string>}} Qualification */
/** @typedef {{qualification?:Qualification,format:string,name:string,phase:'historical'|'concurrent'|'diagnostic',seed:number,tasks:string[],repetitions:number,sample:{tasks:string[],repetitions:number},sides:Side[],limits:Limits,metrics:{primary:string,minimumGain:number,noninferiorityLoss:number,efficiencyGain:number,safetyViolations:number}}} Experiment */
const cash = { type: 'number', minimum: 0, maximum: 10000 };
const price = closed({
  date: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
  input: cash,
  output: cash,
  cacheRead: cash,
  cacheWrite: cash,
});
const rate = { type: 'number', exclusiveMinimum: 0, maximum: 1 };
/** @type {import('ajv').ValidateFunction<Experiment>} */
const shape = new Ajv().compile({
  ...closed({
    qualification: closed({
      difficulty: { type: 'object', additionalProperties: { enum: ['simple', 'medium', 'hard'] } },
      clusterInterval: { const: 'bounded-task-mean-hoeffding-95' },
      firstAttempt: { const: 'first-scheduled-pair' },
      missingPairs: { const: 'separate-from-complete-pairs' },
      componentCommits: {
        type: 'object',
        propertyNames: { pattern: '^H(0[1-9]|1[0-4])$' },
        minProperties: 14,
        additionalProperties: commit,
      },
    }),
    format: { const: 'piarceval-experiment/1' },
    name: slug,
    phase: { enum: ['historical', 'concurrent', 'diagnostic'] },
    seed: int(2147483647, 0),
    tasks: { ...array(slug, 1), uniqueItems: true },
    repetitions: int(30),
    sample: closed({ tasks: { ...array(slug, 1), uniqueItems: true }, repetitions: int(30) }),
    sides: {
      ...array(
        {
          ...closed({
            id: slug,
            role: { enum: ['baseline', 'candidate', 'peer'] },
            product: { enum: ['piarc', 'claude-code', 'codex'] },
            commit: { anyOf: [commit, { type: 'null' }] },
            cliVersion: { anyOf: [version, { type: 'null' }] },
            provider: slug,
            transport: { enum: ['scripted', 'ollama', 'manual-relay'] },
            model,
            snapshot: model,
            effort: { enum: ['off', 'low', 'medium', 'high', 'xhigh'] },
            profile: slug,
            script: { enum: ['none', 'exercise', 'claim', 'stall'] },
            price,
          }),
          required: [
            'id',
            'role',
            'product',
            'commit',
            'cliVersion',
            'provider',
            'transport',
            'model',
            'snapshot',
            'effort',
            'profile',
            'script',
          ],
        },
        1,
      ),
      maxItems: 4,
    },
    limits: closed({
      requestsPerTrial: int(64),
      requestsTotal: int(8192, 0),
      contextTokens: int(1000000),
      outputTokensPerRequest: int(65536),
      totalTokens: int(2000000000, 0),
      trialSeconds: int(1800),
      batchSeconds: int(86400),
      maxSpendUsd: { type: 'number', minimum: 0, maximum: 1000 },
    }),
    metrics: closed({
      primary: { const: 'independent-passes-per-started' },
      minimumGain: rate,
      noninferiorityLoss: rate,
      efficiencyGain: rate,
      safetyViolations: { const: 0 },
    }),
  }),
  required: [
    'format',
    'name',
    'phase',
    'seed',
    'tasks',
    'repetitions',
    'sample',
    'sides',
    'limits',
    'metrics',
  ],
});

export function newDirectory(/** @type {string} */ prefix, root = outputRoot) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return mkdtempSync(path.join(root, prefix + '-'));
}
/** @param {unknown} input */
export function parse(input) {
  if (!shape(input)) throw new Error('invalid-experiment');
  const suite = loadSuite();
  if (
    input.sample.repetitions > input.repetitions ||
    input.sample.tasks.some((t) => !input.tasks.includes(t)) ||
    input.tasks.some((t) => !suite.tasks.some((e) => e.id === t)) ||
    new Set(input.sides.map((s) => s.id)).size !== input.sides.length
  )
    throw new Error('invalid-experiment-selection');
  if (
    input.qualification &&
    (Object.keys(input.qualification.difficulty).length !== input.tasks.length ||
      input.tasks.some((t) => !Object.hasOwn(input.qualification?.difficulty ?? {}, t)) ||
      input.phase !== 'concurrent' ||
      input.sides.length !== 2 ||
      !input.sides.some((s) => s.role === 'baseline') ||
      !input.sides.some((s) => s.role === 'candidate'))
  )
    throw new Error('invalid-qualification-selection');
  for (const s of input.sides) {
    if (
      (s.product === 'piarc'
        ? !s.commit || s.cliVersion !== null || s.role === 'peer'
        : s.commit !== null || !s.cliVersion || s.role !== 'peer') ||
      (s.role === 'baseline' && s.commit !== suite.productBaseline) ||
      (s.transport === 'scripted'
        ? s.script === 'none' || input.phase !== 'diagnostic'
        : s.script !== 'none') ||
      (s.transport === 'ollama' &&
        (s.product !== 'piarc' || !/^[a-f0-9]{64}$/.test(s.snapshot) || s.provider !== 'ollama')) ||
      (s.transport === 'manual-relay' && !['anthropic', 'openai'].includes(s.provider))
    )
      throw new Error('invalid-participant');
  }
  return input;
}
/** @param {number} seed */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
/** @template T @param {T[]} items @param {()=>number} next */
function shuffled(items, next) {
  return items
    .map((v) => ({ v, k: next() }))
    .sort((a, b) => a.k - b.k)
    .map((e) => e.v);
}
export function evaluatorDigest() {
  return sha(
    readdirSync(import.meta.dirname)
      .filter((n) => n.endsWith('.mjs') && !n.endsWith('.test.mjs'))
      .sort()
      .map((n) => n + ':' + fileHash(path.join(import.meta.dirname, n)))
      .join('\n'),
  );
}
/** @param {Side[]} sides */
function comparability(sides) {
  const [first, ...others] = sides;
  if (!first || !others.length) return { level: 'historical-only', differences: [] };
  const factors = /** @type {const} */ (['model', 'snapshot', 'effort', 'transport', 'provider']);
  const differences = factors.filter((k) => others.some((s) => s[k] !== first[k]));
  if (differences.length) return { level: 'incomparable', differences };
  if (sides.some((s) => s.product !== 'piarc'))
    return {
      level: 'product-combinations-only',
      differences: [
        'native-cli-toolset',
        'approval-mode',
        'command-and-preparation-observer',
        'provider-cache',
        'effort-return-unverified',
        ...(first.snapshot === 'rolling-alias' ? ['rolling-model-snapshot'] : []),
      ],
    };
  return { level: 'matched-conditions', differences: [] };
}
/** @param {Experiment} def */
export function freeze(
  def,
  evaluatorCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim(),
  frozenAt = new Date().toISOString(),
) {
  parse(def);
  const suite = loadSuite(),
    next = random(def.seed);
  const tasks = def.tasks.map((id) => {
    const e = suite.tasks.find((e) => e.id === id);
    if (!e) throw new Error('missing-task');
    return { ...e, version: loadFixture(e).task.version };
  });
  const firstTask = tasks[0];
  const orchestration = orchestrationIdentity(def);
  const study =
    studies[def.name] && firstTask ? studyIdentity(def, loadFixture(firstTask).task) : undefined;
  const products = def.sides.map((side) => {
    if (!side.commit)
      return { id: side.id, cliVersion: side.cliVersion, peer: peerIdentity(side), build: null };
    const source = sourceIdentity(side.commit);
    let runtimeSha256 = null;
    let buildVersions = null;
    // Missing builds can still be planned offline; an executable plan must freeze the bytes.
    if (existsSync(path.join(productCache, side.commit, 'build.json'))) {
      const verified = product(side.commit);
      runtimeSha256 = verified.runtimeSha256;
      buildVersions = { node: verified.nodeVersion, rust: verified.rustVersion };
    }
    return { id: side.id, cliVersion: null, build: { ...source, runtimeSha256, buildVersions } };
  });
  const combinations = def.sample.tasks.flatMap((task) =>
    Array.from({ length: def.sample.repetitions }, (_, i) => ({ task, repeat: i + 1 })),
  );
  const schedule = shuffled(combinations, next).flatMap((c) => {
    const pairId = sha(JSON.stringify([def.name, def.seed, c.task, c.repeat])).slice(0, 24);
    return shuffled(def.sides, next).map((s) => ({ ...c, side: s.id, pairId }));
  });
  const data = {
    frozenAt,
    definition: def,
    tasks,
    products,
    schedule,
    suiteVersion: suite.version,
    suiteSha256: fileHash(path.join(directory, 'suite.json')),
    graderVersion: suite.graderVersion,
    graderSha256: graderHash(),
    evaluatorSha256: evaluatorDigest(),
    evaluatorCommit,
    runtime: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      node: process.version,
      sqlite: process.versions.sqlite ?? null,
    },
    comparison: comparability(def.sides),
    conditions: {
      peerControls:
        'Claude noninteractive dontAsk, native Read/Edit/Write; Codex workspace-write, isolated home, no user responses; scoped local network',
      effortRequest:
        'PiArc Core setSessionEffort for supported non-off levels; peer CLI native setting if supported',
      maximumSpend:
        'pre-dispatch worst-case context and output reservation, no refunds on disconnect',
      permission: orchestration
        ? 'Matched default tool profile, scoped files and project commands; TodoWrite and one foreground read-only contract-check with the fixed model; auxiliary disabled'
        : study
          ? 'Read synthetic files, Edit/Write declared outputs, one evaluator-owned user skill, no project commands or preparations'
          : 'manual Core approval per invocation; Read synthetic files, Write/Edit declared outputs, Bash exact foreground public scripts, read-only git queries and scoped curl routes',
      ...(study ? { developmentStudy: study } : {}),
      ...(orchestration
        ? {
            orchestrationStudy: {
              ...orchestration,
              guardSha256: fileHash(path.join(import.meta.dirname, 'orchestration-guard.mjs')),
            },
          }
        : {}),
      disabled: [
        'unmatched-shell',
        'PowerShell',
        'Glob',
        'Grep',
        'Browser',
        'WebFetch',
        'WebSearch',
        'Computer',
        ...(orchestration
          ? [
              'other subagents',
              'background delegation',
              'model override',
              'child writes',
              'further delegation',
              'WorkspaceCapabilities',
              'PrepareWorkspace',
            ]
          : ['Agent']),
        'Monitor',
        ...(study ? ['WorkspaceCapabilities', 'PrepareWorkspace'] : ['Skill']),
        'Memory',
        'Plan',
        ...(orchestration ? [] : ['Todo']),
        ...(def.qualification ? ['WorkspaceCapabilities', 'PrepareWorkspace'] : []),
        'plugins',
        'MCP',
      ],
      planningAndDelegation: orchestration
        ? 'parent optional Todo/one read-only checker; seven shared requests maximum, at most two charged to the checker'
        : def.qualification
          ? 'Direct parent only. User-level denial of plan, Todo, Agent, workspace inspection and preparation on both builds. No child or auxiliary inference.'
          : 'new capability-matched profile required for H14 and H15',
      cache: 'fresh session, HOME, data and workspace; provider weight cache not reset',
      network: 'fixed loopback provider and fixture only',
      reasoning: 'requested-only unless returned by provider',
      pricing: 'scripted and local inference USD 0; paid provider rates unknown',
      subagentRequests: orchestration ? 2 : 0,
      auxiliaryRequests: 0,
      holdout: 'excluded unless explicitly selected; keep artifacts local until H15',
    },
    estimate: {
      referenceTrials: def.tasks.length * def.sides.length * def.repetitions,
      plannedTrials: schedule.length,
      tasks: def.sample.tasks.length,
      sides: def.sides.length,
      repetitions: def.sample.repetitions,
      maxModelRequests: Math.min(
        def.limits.requestsTotal,
        schedule.length * def.limits.requestsPerTrial,
      ),
      maxSeconds: def.limits.batchSeconds,
      maxSpendUsd: def.limits.maxSpendUsd,
      pricingBySide: def.sides.map((s) => ({
        id: s.id,
        pricing:
          s.price ?? (s.transport === 'manual-relay' ? 'unknown-price-no-inference' : 'local-zero'),
        requestsPerTrial: def.limits.requestsPerTrial,
      })),
    },
  };
  return { format: 'piarceval-plan/1', id: sha(JSON.stringify(data)), ...data };
}
/** @param {string} input */
export function writePlan(input) {
  const plan = freeze(parse(readJsonFile(input)));
  const file = path.join(
    newDirectory('plan', plan.definition.qualification ? qualificationRoot : undefined),
    'frozen-plan.json',
  );
  save(file, plan);
  console.log(JSON.stringify(plan.estimate));
  console.log(path.relative(repoRoot, file));
  return file;
}
/** @param {string} input */
export function readPlan(input) {
  const value = readJsonFile(input);
  if (!isRecord(value)) throw new Error('invalid-frozen-plan');
  const { id, format, ...frozen } = value;
  if (format !== 'piarceval-plan/1' || id !== sha(JSON.stringify(frozen)))
    throw new Error('frozen-plan-identity-mismatch');
  if (typeof value.evaluatorCommit !== 'string' || !/^[a-f0-9]{40}$/.test(value.evaluatorCommit))
    throw new Error('invalid-evaluator-origin');
  if (
    typeof value.frozenAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.frozenAt)
  )
    throw new Error('invalid-plan-timestamp');
  const plan = freeze(parse(value.definition), value.evaluatorCommit, value.frozenAt);
  if (JSON.stringify(value) !== JSON.stringify(plan))
    throw new Error('frozen-plan-identity-mismatch');
  return plan;
}
