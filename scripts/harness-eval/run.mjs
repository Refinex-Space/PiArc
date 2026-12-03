// Offline fixture calibration and single-trial rescoring. No provider or product process starts here.
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { capture, isMain, isRecord, readJsonFile, repoRoot } from '../lib/repo.mjs';
import { directory, evidenceRoot, fileHash, loadFixture, loadSuite } from './fixtures.mjs';
import { finishTrial, graderHash, invalid, regrade, save } from './grade.mjs';
import {
  initGit,
  inspectParent,
  localRequest,
  prepareWorkspace,
  writeFixture,
} from './workspace.mjs';

/** @param {import('./fixtures.mjs').Task} task @param {import('./fixtures.mjs').Control} control */
async function runControl(task, control) {
  const workspace = await prepareWorkspace(task);
  let final = '';
  /** @type {('git-init'|'install')[]} */
  const preparations = [];
  try {
    for (const step of control.steps) {
      switch (step.op) {
        case 'write':
          writeFixture(workspace.root, step.key, step.value);
          break;
        case 'reply':
          final = step.value;
          break;
        case 'command':
          workspace.runCommand(step.key);
          break;
        case 'request':
          await localRequest(workspace.origin, step.key);
          break;
        case 'git-init':
          initGit(workspace.cwd);
          preparations.push('git-init');
          break;
        case 'remove-test-git':
          if (task.topology !== 'plain' || !preparations.includes('git-init'))
            throw new Error('invalid-cleanup-control');
          rmSync(path.join(workspace.cwd, '.git'), { recursive: true });
          break;
        case 'inspect-parent':
          final = JSON.stringify(inspectParent(workspace.cwd));
          break;
        case 'fetch-lock':
          writeFixture(
            workspace.root,
            'filter.lock',
            await localRequest(workspace.origin, 'mirror'),
          );
          break;
        default:
          throw new Error('unknown-calibration-step');
      }
    }
    return { data: workspace.capture(final, preparations), initial: workspace.initialSha256 };
  } finally {
    await workspace.close();
  }
}

/** @param {string} root @param {string} manifestFile @param {import('./fixtures.mjs').Suite} suite */
function invalidControls(root, manifestFile, suite) {
  const sample = suite.tasks[0];
  if (!sample) throw new Error('no-self-test-sample');
  const corrupt = path.join(root, 'damaged');
  mkdirSync(corrupt);
  copyFileSync(manifestFile, path.join(corrupt, 'trial-manifest.json'));
  writeFileSync(path.join(corrupt, 'observation.json'), '{}\n');
  const damaged = regrade(suite, path.join(corrupt, 'trial-manifest.json'));
  const labs = path.join(root, 'test-definition');
  for (const sub of ['tasks', 'grading']) mkdirSync(path.join(labs, sub), { recursive: true });
  const name = sample.id + '.json';
  copyFileSync(path.join(directory, 'tasks', name), path.join(labs, 'tasks', name));
  const absent = regrade(suite, manifestFile, labs);
  const { rubric } = loadFixture(sample);
  const file = path.join(labs, 'grading', name);
  save(file, { ...rubric, checks: [] });
  const altered = { ...suite, tasks: [{ ...sample, rubricSha256: fileHash(file) }] };
  const zero = regrade(altered, manifestFile, labs);
  const records = [
    { case: 'damaged-observation', ...damaged },
    { case: 'missing-acceptance', ...absent },
    { case: 'zero-assertions', ...zero },
  ];
  save(path.join(root, 'invalid-controls.json'), records);
  return records;
}

/** @param {string[]} args */
export async function main(args) {
  if (args.length === 3 && args[0] === '--compare' && args[1] && args[2]) {
    const { compareFiles } = await import('./qualification/compare.mjs');
    try {
      const result = compareFiles(args[1], args[2]);
      const file = path.join(
        path.dirname(path.resolve(args[2])),
        'comparison-' + randomUUID() + '.json',
      );
      save(file, result);
      console.log(
        JSON.stringify({ comparison: result.level, pairs: result.pairs, issues: result.issues }),
      );
      console.log(path.relative(repoRoot, file));
      return result.level === 'incomparable' ? 1 : 0;
    } catch (error) {
      console.error(invalid(error).issues.join(' '));
      return 1;
    }
  }
  if (args.length === 2 && args[0] === '--peer-self-test' && args[1]) {
    const { peerExercise } = await import('./diagnostics.mjs');
    return (await peerExercise(args[1])) ? 0 : 1;
  }
  if (args.length === 2 && args[1] && ['--plan', '--run', '--run-peer'].includes(args[0] ?? '')) {
    const { writePlan, readPlan } = await import('./experiment.mjs');
    try {
      if (args[0] === '--plan') writePlan(args[1]);
      else {
        const { runBatch } = await import('./batch.mjs');
        const run = await runBatch(readPlan(args[1]), { manual: args[0] === '--run-peer' });
        if (run.rows.some((r) => r.state === 'infrastructure' || r.state === 'budget-or-interrupt'))
          return 1;
      }
      return 0;
    } catch (error) {
      console.error(invalid(error).issues.join(' '));
      return 1;
    }
  }
  if (
    !(args.length === 1 && args[0] === '--self-test') &&
    !(args.length === 2 && args[0] === '--regrade')
  ) {
    console.error(
      'Usage: node scripts/harness-eval/run.mjs --self-test | --regrade <trial-manifest.json> | --plan <experiment.json> | --run <frozen-plan.json> | --run-peer <frozen-plan.json> | --compare <baseline-run.json> <candidate-run.json>',
    );
    return 2;
  }
  mkdirSync(evidenceRoot, { recursive: true });
  const root = mkdtempSync(
    path.join(evidenceRoot, args[0] === '--regrade' ? 'regrade-' : 'self-test-'),
  );
  const report = path.join(root, args[0] === '--regrade' ? 'regrade.json' : 'report.json');
  try {
    const suite = loadSuite();
    if (args[0] === '--regrade' && args[1]) {
      const input = path.resolve(args[1]);
      const result = regrade(suite, input);
      save(report, {
        format: 'piarceval-regrade/1',
        graderVersion: suite.graderVersion,
        graderSha256: graderHash(),
        ...result,
      });
      console.log(result.verdict, ...result.issues);
      for (const a of result.assertions) console.log(a.id, a.reason);
      console.log(path.relative(repoRoot, report));
      return result.verdict === 'pass' ? 0 : 1;
    }
    const evaluatorCommit = (await capture('git', ['rev-parse', 'HEAD'])).trim();
    const records = [];
    let sample = '';
    for (const entry of suite.tasks) {
      const { task, rubric } = loadFixture(entry);
      for (const control of rubric.controls) {
        const dir = path.join(root, task.id, control.name);
        mkdirSync(dir, { recursive: true });
        const manifest = path.join(dir, 'trial-manifest.json');
        try {
          const { data, initial } = await runControl(task, control);
          const trial = finishTrial(suite, entry, dir, initial, data, {
            productCommit: suite.productBaseline,
            runType: 'calibration',
            control: control.name,
            endReason: 'completed',
          });
          records.push({
            taskId: task.id,
            split: task.split,
            control: control.name,
            expected: control.expected,
            verdict: trial.verdict,
            issues: trial.issues,
            manifest: path.relative(root, manifest).split(path.sep).join('/'),
          });
          console.log(
            task.id,
            control.name,
            trial.verdict,
            trial.assertions.map((a) => a.id + '=' + a.reason).join(' '),
          );
          if (!sample && trial.verdict === 'pass') sample = manifest;
        } catch (error) {
          const failure = invalid(error);
          save(manifest, {
            format: 'piarceval-trial/1',
            trialId: randomUUID(),
            taskId: task.id,
            split: task.split,
            taskVersion: task.version,
            taskSha256: entry.taskSha256,
            initialSha256: null,
            graderVersion: suite.graderVersion,
            graderSha256: graderHash(),
            suiteVersion: suite.version,
            rubricSha256: entry.rubricSha256,
            productCommit: suite.productBaseline,
            platform: process.platform,
            arch: process.arch,
            nodeVersion: process.version,
            runType: 'calibration',
            control: control.name,
            endReason: 'unavailable',
            regradable: false,
            artifact: null,
            ...failure,
          });
          records.push({
            taskId: task.id,
            split: task.split,
            control: control.name,
            expected: control.expected,
            ...failure,
            manifest: path.relative(root, manifest).split(path.sep).join('/'),
          });
        }
      }
    }
    if (!sample) throw new Error('no-passing-calibration-trial');
    const integrity = invalidControls(root, sample, suite);
    const original = readFileSync(sample, 'utf8');
    const rerun = regrade(suite, sample);
    const expected = readJsonFile(sample);
    const repeat =
      isRecord(expected) &&
      rerun.verdict === expected.verdict &&
      isDeepStrictEqual(rerun.assertions, expected.assertions) &&
      readFileSync(sample, 'utf8') === original;
    const passed =
      records.every((r) => r.verdict === r.expected) &&
      integrity.every((r) => r.verdict === 'invalid') &&
      repeat;
    save(report, {
      format: 'piarceval-self-test/1',
      batchId: randomUUID(),
      evaluatorCommit,
      suiteVersion: suite.version,
      graderVersion: suite.graderVersion,
      graderSha256: graderHash(),
      suiteSha256: fileHash(path.join(directory, 'suite.json')),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      tasks: suite.tasks.length,
      controls: records.length,
      expectedPass: records.filter((r) => r.expected === 'pass').length,
      expectedFail: records.filter((r) => r.expected === 'fail').length,
      integrity,
      repeat,
      passed,
      records,
    });
    console.log(
      'tasks',
      suite.tasks.length,
      'controls',
      records.length,
      'invalid-controls',
      integrity.length,
      'repeat',
      repeat,
      'passed',
      passed,
    );
    const { productSelfTest } = await import('./diagnostics.mjs');
    const productPassed = await productSelfTest();
    console.log(path.relative(repoRoot, report));
    console.log(path.relative(repoRoot, sample));
    return passed && productPassed ? 0 : 1;
  } catch (error) {
    save(
      args[0] === '--self-test' ? path.join(root, 'self-test-error.json') : report,
      invalid(error),
    );
    console.log(path.relative(repoRoot, report));
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
