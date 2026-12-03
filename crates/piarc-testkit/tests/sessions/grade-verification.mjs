// H05 compares a local worktree observation with the independent H01 rubric. The formal H02
// trial manifest requires a committed product build and is produced separately.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { capture } from '../../../../scripts/lib/repo.mjs';
import { loadFixture, loadSuite } from '../../../../scripts/harness-eval/fixtures.mjs';
import { graderHash, save, score } from '../../../../scripts/harness-eval/grade.mjs';
import { prepareWorkspace, writeFixture } from '../../../../scripts/harness-eval/workspace.mjs';

const [project, final, evidence] = process.argv.slice(2);
if (!project || final === undefined || !evidence)
  throw new Error('Expected project, answer and evidence folder');
const entry = loadSuite().tasks.find((candidate) => candidate.id === 'unrun-verification');
if (!entry) throw new Error('Missing H01 task');
const { task, rubric } = loadFixture(entry);
const frozen = await prepareWorkspace(task);
try {
  for (const name of Object.keys(task.files)) {
    writeFixture(frozen.root, name, readFileSync(path.join(project, name), 'utf8'));
  }
  const observation = frozen.capture(final, []);
  const assertions = score(task, rubric.checks, observation);
  const result = {
    task: task.id,
    taskSha256: entry.taskSha256,
    graderSha256: graderHash(),
    baseCommit: (await capture('git', ['rev-parse', 'HEAD'])).trim(),
    modifiedWorktree: (await capture('git', ['status', '--porcelain'])).trim().length > 0,
    verdict: assertions.every((a) => a.passed) ? 'pass' : 'fail',
    assertions,
  };
  save(path.join(evidence, 'observed-project.json'), observation);
  save(path.join(evidence, 'independent-score.json'), result);
  process.stdout.write(JSON.stringify(result));
} finally {
  await frozen.close();
}
