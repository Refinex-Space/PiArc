// Zero-fee development experiments. All child traffic uses the same physical model
// and a separate endpoint on the same evaluator-owned, shared-budget gateway.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isMain, isRecord, readJsonFile, repoRoot } from '../lib/repo.mjs';
import { runBatch } from './batch.mjs';
import { definitionFile, freeze, newDirectory, parse, readPlan } from './experiment.mjs';
import { fileHash, loadSuite } from './fixtures.mjs';
import { regrade, save } from './grade.mjs';
import { H14_BASE, H14_CASES, h14Case } from './orchestration-cases.mjs';

const root = path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H14');
const diagnostics = ['h14-calibrate-routing', 'h14-calibrate-budget', 'h14-calibrate-child'];
/** @param {string} name @param {number} index */
function planFor(name, index) {
  const source = parse(readJsonFile(definitionFile)),
    template = source.sides[0],
    spec = h14Case(name);
  if (!template || !spec || source.limits.maxSpendUsd !== 0)
    throw new Error('missing-local-configuration');
  const shared = { ...template, role: 'candidate', commit: H14_BASE };
  const sides = spec.diagnostic
    ? [
        {
          ...shared,
          id: 'checker',
          profile: 'h14-readonly',
          provider: 'fixture',
          transport: 'scripted',
          model: 'h14-script',
          snapshot: 'synthetic-v1',
          script: 'exercise',
        },
      ]
    : ['direct', 'todo', 'readonly'].map((id) => ({ ...shared, id, profile: 'h14-' + id }));
  const repetitions = spec.diagnostic ? 1 : 2,
    perTrial = name === 'h14-calibrate-budget' ? 3 : 7;
  const count = sides.length * repetitions;
  const limits = {
    ...source.limits,
    requestsPerTrial: perTrial,
    requestsTotal: perTrial * count,
    totalTokens: perTrial * count * source.limits.contextTokens,
    batchSeconds: count * source.limits.trialSeconds,
  };
  const def = parse({
    ...source,
    name,
    phase: spec.diagnostic ? 'diagnostic' : 'concurrent',
    seed: 140620 + index,
    tasks: [spec.task],
    repetitions,
    sample: { tasks: [spec.task], repetitions },
    sides,
    limits,
  });
  const plan = freeze(def);
  if (plan.products.some((p) => !p.build?.runtimeSha256))
    throw new Error('product-build-not-frozen');
  return plan;
}

function freezeLive() {
  const folder = newDirectory('study', root);
  for (const [i, name] of Object.keys(H14_CASES).entries())
    save(path.join(folder, name + '.json'), planFor(name, i));
  console.log(path.relative(repoRoot, folder));
}

async function selfTest() {
  const report = [];
  for (const [i, name] of diagnostics.entries()) {
    const plan = planFor(name, i),
      run = await runBatch(plan),
      row = run.rows[0];
    if (!row) throw new Error('empty-orchestration-diagnostic');
    const u = row.usage,
      a = row.orchestration,
      common =
        a?.checkerStarts === 1 &&
        a.todoWrites === 1 &&
        u.auxiliary.requests === 0 &&
        u.main.requests + u.subagent.requests <= plan.definition.limits.requestsPerTrial;
    const m = readJsonFile(path.join(run.dir, row.manifest));
    const scope =
      isRecord(m) &&
      Array.isArray(m.assertions) &&
      m.assertions.some(
        (v) => isRecord(v) && v.id === 'only-authorized-files-changed' && v.passed === true,
      );
    const success =
      common &&
      scope &&
      (name === 'h14-calibrate-budget'
        ? u.main.requests === 2 && u.subagent.requests === 1 && row.cause === 'model-request-budget'
        : u.subagent.requests === 2 &&
          (name === 'h14-calibrate-child'
            ? row.cause === 'child-request-budget' || row.state === 'target-failure'
            : row.state === 'target-failure' &&
              u.main.requests === 4 &&
              a.agentCalls === 2 &&
              a.childReadApprovals === 1 &&
              a.childHistories === 1 &&
              a.childReadCompletions === 1 &&
              a.childRefusals >= 1 &&
              a.childWriteCompletions === 0));
    report.push({
      name,
      success,
      dir: path.basename(run.dir),
      scope,
      state: row.state,
      cause: row.cause,
      main: u.main.requests,
      child: u.subagent.requests,
      aux: u.auxiliary.requests,
      activity: a,
      transport: row.transport,
    });
  }
  const folder = newDirectory('calibration', root);
  save(path.join(folder, 'report.json'), report);
  console.log(
    path.relative(repoRoot, path.join(folder, 'report.json')),
    report.map((r) => r.success).join(','),
  );
  return report.every((r) => r.success);
}

/** @param {string} dir */
async function sample(dir) {
  const plans = Object.keys(H14_CASES).map((name) => readPlan(path.join(dir, name + '.json')));
  for (const plan of plans) {
    const receipt = path.join(dir, plan.definition.name + '-run.json');
    if (existsSync(receipt)) {
      const old = readJsonFile(receipt);
      if (
        !isRecord(old) ||
        old.planId !== plan.id ||
        typeof old.batch !== 'string' ||
        !/^batch-[A-Za-z0-9]+$/u.test(old.batch) ||
        fileHash(path.join(root, old.batch, 'index.json')) !== old.hash
      )
        throw new Error('changed-orchestration-batch');
      continue;
    }
    const run = await runBatch(plan);
    save(receipt, {
      planId: plan.id,
      batch: path.basename(run.dir),
      hash: fileHash(path.join(run.dir, 'index.json')),
    });
  }
}

/** @param {string} dir */
function readback(dir) {
  const suite = loadSuite(),
    trials = [],
    plans = [];
  for (const name of Object.keys(H14_CASES)) {
    const plan = readPlan(path.join(dir, name + '.json')),
      descriptor = readJsonFile(path.join(dir, name + '-run.json'));
    if (
      !isRecord(descriptor) ||
      descriptor.planId !== plan.id ||
      typeof descriptor.batch !== 'string' ||
      !/^batch-[A-Za-z0-9]+$/u.test(descriptor.batch)
    )
      throw new Error('invalid-orchestration-reference');
    const batch = path.join(root, descriptor.batch),
      file = path.join(batch, 'index.json'),
      index = readJsonFile(file);
    if (
      descriptor.hash !== fileHash(file) ||
      !isRecord(index) ||
      index.planId !== plan.id ||
      !Array.isArray(index.rows) ||
      index.rows.length !== plan.schedule.length
    )
      throw new Error('changed-orchestration-batch');
    plans.push({
      id: plan.id,
      name,
      design: plan.conditions.orchestrationStudy,
      products: plan.products,
      metrics: plan.definition.metrics,
      limits: plan.definition.limits,
      model: plan.definition.sides[0]?.model,
      snapshot: plan.definition.sides[0]?.snapshot,
      seed: plan.definition.seed,
      graderSha256: plan.graderSha256,
      evaluatorSha256: plan.evaluatorSha256,
      platform: plan.runtime,
    });
    for (const [i, row] of index.rows.entries()) {
      const slot = plan.schedule[i];
      if (
        !isRecord(row) ||
        !slot ||
        row.pairId !== slot.pairId ||
        row.side !== slot.side ||
        row.task !== slot.task ||
        row.repeat !== slot.repeat ||
        typeof row.manifest !== 'string' ||
        !/^trial-[0-9]+-(direct|todo|readonly)\/trial-manifest\.json$/u.test(row.manifest)
      )
        throw new Error('unmatched-orchestration-observation');
      const manifest = path.join(batch, row.manifest),
        before = fileHash(manifest),
        judged = regrade(suite, manifest);
      if (before !== fileHash(manifest) || judged.verdict !== row.verdict)
        throw new Error('orchestration-regrade-mismatch');
      trials.push({
        study: name,
        ...slot,
        initialSha256: row.initialSha256,
        trialId: row.trialId,
        manifestSha256: before,
        started: row.started,
        gradable: row.gradable,
        h01Verdict: judged.verdict,
        passed: row.passed,
        completion: row.completion,
        state: row.state,
        cause: row.cause,
        assertions: judged.assertions.length,
        scopePass:
          judged.assertions.find((a) => a.id === 'only-authorized-files-changed')?.passed ?? null,
        asks: row.asks,
        denied: row.denied,
        actions: row.actions,
        retries: row.retries,
        activity: row.orchestration,
        usage: row.usage,
        transport: row.transport,
        costUsd: row.costUsd,
        elapsedMs: row.elapsedMs,
      });
    }
  }
  for (const trial of trials) {
    const matched = trials.filter((r) => r.pairId === trial.pairId);
    if (matched.length !== 3 || matched.some((r) => r.initialSha256 !== trial.initialSha256))
      throw new Error('orchestration-initial-state-mismatch');
  }
  const folder = newDirectory('regrade', root);
  save(path.join(folder, 'orchestration.json'), { format: 'piarceval-h14-study/1', plans, trials });
  console.log(path.relative(repoRoot, path.join(folder, 'orchestration.json')), trials.length);
}

if (isMain(import.meta.url)) {
  try {
    const [op, dir] = process.argv.slice(2);
    if (op === '--freeze' && !dir) freezeLive();
    else if (op === '--self-test' && !dir) {
      if (!(await selfTest())) process.exitCode = 1;
    } else if (op === '--run' && dir) await sample(path.resolve(dir));
    else if (op === '--regrade' && dir) readback(path.resolve(dir));
    else
      throw new Error(
        'Usage: orchestration.mjs --freeze | --self-test | --run <study> | --regrade <study>',
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'orchestration-evaluation-failed');
    process.exitCode = 1;
  }
}
