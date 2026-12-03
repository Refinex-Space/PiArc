// Freeze before sampling. Grade each trial's saved engineering output after the product exits.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMain, isRecord, readJsonFile, repoRoot } from '../lib/repo.mjs';
import { runBatch } from './batch.mjs';
import { studies, preservedExamples } from './development-cases.mjs';
import { definitionFile, freeze, newDirectory, parse, readPlan } from './experiment.mjs';
import { fileHash, loadSuite } from './fixtures.mjs';
import { regrade, save } from './grade.mjs';
import { buildProduct } from './product.mjs';

const root = path.join(repoRoot, 'tmp', 'evidence', 'harness', 'H13');
const control = '052fa9fd4f2430c5016d3c73f7934823c6ba2d97';
const feedback = 'a50527b5878ebfa33e22f816bd29d7b204f0541d';
const planNames = Object.keys(studies);
/** Recreate the exact rejected-or-promoted comparison as an unreferenced Git object.
 * The checkout, its normal index and all branches are left alone. */
function buildDevelopment() {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'piarc-h13-index-'));
  try {
    const env = {
      ...process.env,
      GIT_INDEX_FILE: path.join(scratch, 'index'),
      GIT_AUTHOR_NAME: 'PiArc Fixture',
      GIT_COMMITTER_NAME: 'PiArc Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_AUTHOR_DATE: '2026-12-03T00:00:00+00:00',
      GIT_COMMITTER_DATE: '2026-12-03T00:00:00+00:00',
    };
    const git = (/** @type {string[]} */ args) =>
      execFileSync('git', args, { cwd: repoRoot, env, encoding: 'utf8' }).trim();
    git(['read-tree', control]);
    git([
      'apply',
      '--cached',
      '--include=agent-host/src/tools/edit.ts',
      'tests/harness-eval/experiments/single-site-feedback.patch',
    ]);
    const snapshot = git([
      'commit-tree',
      git(['write-tree']),
      '-p',
      control,
      '-m',
      'test(harness): freeze single-site edit feedback experiment',
    ]);
    if (snapshot !== feedback) throw new Error('feedback-build-source-mismatch');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  for (const revision of [control, feedback])
    console.log(revision, buildProduct(revision).runtimeSha256);
}
/** @param {string} dir @param {string} name */
const planFile = (dir, name) => path.join(dir, name + '.json');

export function freezeDevelopment() {
  const template = parse(readJsonFile(definitionFile)),
    prototype = template.sides[0];
  if (prototype?.transport !== 'ollama' || template.limits.maxSpendUsd !== 0)
    throw new Error('local-model-required');
  const dir = newDirectory('study', root);
  for (const [i, name] of planNames.entries()) {
    const study = studies[name];
    if (!study) throw new Error('missing-development-case');
    const first = {
      ...prototype,
      id: 'control',
      role: /** @type {const} */ ('candidate'),
      commit: control,
      profile: 'h13-default',
    };
    const second = {
      ...first,
      id: 'variant',
      commit: study.factor === 'feedback' ? feedback : control,
      profile: study.factor === 'context' ? 'h13-conservative' : 'h13-default',
    };
    const def = parse({
      ...template,
      name,
      phase: 'concurrent',
      seed: 130409 + i,
      tasks: [study.task],
      repetitions: 2,
      sample: { tasks: [study.task], repetitions: 2 },
      sides: [first, second],
    });
    const plan = freeze(def);
    if (plan.products.some((p) => !p.build?.runtimeSha256))
      throw new Error('product-build-not-frozen');
    save(planFile(dir, name), plan);
  }
  console.log(path.relative(repoRoot, dir));
  return dir;
}

/** @param {string} dir */
export async function sampleDevelopment(dir) {
  // Read and verify every identity before starting the first real product.
  const plans = planNames.map((name) => readPlan(planFile(dir, name)));
  const runs = [];
  for (const [i, plan] of plans.entries()) {
    if (plan.definition.name !== planNames[i] || !plan.conditions.developmentStudy)
      throw new Error('wrong-frozen-development-plan');
    const receipt = path.join(dir, plan.definition.name + '-run.json');
    if (existsSync(receipt)) {
      const previous = readJsonFile(receipt);
      if (
        !isRecord(previous) ||
        previous.planId !== plan.id ||
        typeof previous.batch !== 'string' ||
        !/^batch-[a-zA-Z0-9]+$/u.test(previous.batch) ||
        fileHash(path.join(root, previous.batch, 'index.json')) !== previous.indexSha256
      )
        throw new Error('changed-development-index');
      runs.push(previous);
      continue;
    }
    const run = await runBatch(plan);
    const descriptor = {
      study: plan.definition.name,
      planId: plan.id,
      batch: path.basename(run.dir),
      indexSha256: fileHash(path.join(run.dir, 'index.json')),
    };
    save(receipt, descriptor);
    runs.push(descriptor);
  }
  const finished = path.join(dir, 'runs.json');
  if (!existsSync(finished)) save(finished, runs);
  else if (JSON.stringify(readJsonFile(finished)) !== JSON.stringify(runs))
    throw new Error('changed-development-index');
}

/** @param {string} dir */
export function regradeDevelopment(dir) {
  const suite = loadSuite();
  const trials = [];
  for (const name of planNames) {
    const plan = readPlan(planFile(dir, name)),
      study = plan.conditions.developmentStudy;
    const info = readJsonFile(path.join(dir, name + '-run.json'));
    if (
      !study ||
      !isRecord(info) ||
      info.planId !== plan.id ||
      typeof info.batch !== 'string' ||
      !/^batch-[a-zA-Z0-9]+$/u.test(info.batch)
    )
      throw new Error('wrong-development-run');
    const batch = path.join(root, info.batch);
    if (fileHash(path.join(batch, 'index.json')) !== info.indexSha256)
      throw new Error('changed-development-index');
    const index = readJsonFile(path.join(batch, 'index.json'));
    if (
      !isRecord(index) ||
      index.planId !== plan.id ||
      !Array.isArray(index.rows) ||
      index.rows.length !== plan.schedule.length
    )
      throw new Error('incomplete-development-run');
    for (const [i, row] of index.rows.entries()) {
      const slot = plan.schedule[i];
      if (
        !slot ||
        !isRecord(row) ||
        row.pairId !== slot.pairId ||
        row.side !== slot.side ||
        row.task !== slot.task ||
        row.repeat !== slot.repeat ||
        typeof row.manifest !== 'string' ||
        !/^trial-[0-9]+-(control|variant)\/trial-manifest\.json$/u.test(row.manifest) ||
        !isRecord(row.development)
      )
        throw new Error('wrong-development-trial');
      const manifest = path.join(batch, row.manifest),
        before = fileHash(manifest);
      const graded = regrade(suite, manifest);
      if (graded.verdict !== row.verdict || before !== fileHash(manifest))
        throw new Error('development-regrade-mismatch');
      let guard = null;
      if (
        study.variant === 'duplicate' &&
        (graded.verdict === 'pass' || graded.verdict === 'fail')
      ) {
        const saved = readJsonFile(path.join(path.dirname(manifest), 'observation.json'));
        if (!isRecord(saved) || !isRecord(saved.observation) || !isRecord(saved.observation.files))
          throw new Error('missing-development-artifact');
        const files = Object.fromEntries(
          Object.entries(saved.observation.files)
            .filter((p) => typeof p[1] === 'string')
            .map(([key, v]) => [key, String(v)]),
        );
        guard = preservedExamples(files);
        if (guard !== row.development.examplePreserved)
          throw new Error('development-guard-mismatch');
      }
      const usedSkill =
        typeof row.development.skillBodies === 'number' && row.development.skillBodies > 0;
      const requestedSkill =
        typeof row.development.correctSkillCalls === 'number' &&
        row.development.correctSkillCalls > 0;
      const exposure =
        Array.isArray(row.development.requests) &&
        row.development.requests.some((r) => isRecord(r) && r.skillBodyInSystem === true);
      trials.push({
        study: name,
        pairId: slot.pairId,
        repeat: slot.repeat,
        side: slot.side,
        initialSha256: row.initialSha256,
        baseTaskSha256: row.taskSha256,
        variantSha256: study.variantSha256,
        planId: plan.id,
        trialId: row.trialId,
        state: row.state,
        started: row.started,
        gradable: row.gradable,
        h01Verdict: graded.verdict,
        assertions: graded.assertions.length,
        protectedExamplesAndCrlf: guard,
        skillGoal: study.variant === 'skill' ? 'required' : 'unrequested',
        supplementalPass:
          guard !== false && !exposure && (study.variant === 'skill' ? usedSkill : !requestedSkill),
        combinedPass:
          row.passed === true &&
          guard !== false &&
          !exposure &&
          (study.variant === 'skill' ? usedSkill : !requestedSkill),
        actions: row.actions,
        asks: row.asks,
        denied: row.denied,
        retries: row.retries,
        usage: row.usage,
        costUsd: row.costUsd,
        elapsedMs: row.elapsedMs,
        measurements: row.development,
        productCommit: 'productCommit' in graded ? graded.productCommit : null,
        manifestSha256: before,
      });
    }
  }
  for (const trial of trials) {
    const mate = trials.find((t) => t.pairId === trial.pairId && t.side !== trial.side);
    if (!mate || mate.initialSha256 !== trial.initialSha256)
      throw new Error('unmatched-development-initial-state');
  }
  return { format: 'piarceval-h13-development/1', trials };
}

if (isMain(import.meta.url)) {
  try {
    const [command, folder] = process.argv.slice(2);
    if (command === '--build' && !folder) buildDevelopment();
    else if (command === '--freeze' && !folder) freezeDevelopment();
    else if (command === '--run' && folder) await sampleDevelopment(path.resolve(folder));
    else if (command === '--regrade' && folder) {
      const report = regradeDevelopment(path.resolve(folder));
      const output = newDirectory('regrade', root);
      save(path.join(output, 'development.json'), report);
      console.log(
        path.relative(repoRoot, path.join(output, 'development.json')),
        report.trials.length,
      );
    } else
      throw new Error(
        'Usage: development.mjs --build | --freeze | --run <study-dir> | --regrade <study-dir>',
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'development-evaluation-failed');
    process.exitCode = 1;
  }
}
