// Read-only release triage for the checked-out commit. A rehearsal and a tagged run
// share a workflow file but have different effects and must be shown separately.
import { execFileSync } from 'node:child_process';
import { isMain, isRecord, repoRoot } from '../lib/repo.mjs';

const stages = [
  { label: 'CI', file: 'ci.yml' },
  { label: 'Dependency audit', file: 'deps-security.yml' },
  { label: 'L3', file: 'l3-nightly.yml' },
  { label: 'Performance', file: 'perf-nightly.yml' },
  { label: 'Full Nightly', file: 'nightly.yml' },
  { label: 'Four-platform rehearsal', file: 'release.yml', event: 'workflow_dispatch' },
  { label: 'Tagged release', file: 'release.yml', event: 'push' },
];

/** @param {unknown} response @param {string} sha @param {string} repo @param {string} tag */
export function releaseStages(response, sha, repo, tag) {
  if (!isRecord(response) || !Array.isArray(response.workflow_runs))
    throw new Error('Invalid workflow run list');
  const runs = response.workflow_runs
    .filter(isRecord)
    .filter(
      (run) =>
        run.head_sha === sha &&
        isRecord(run.head_repository) &&
        run.head_repository.full_name === repo,
    );
  return stages.map(({ label, file, event }) => {
    const matches = runs.filter(
      (r) =>
        r.path === '.github/workflows/' + file &&
        (!event || r.event === event) &&
        (event !== 'push' || r.head_branch === tag),
    );
    matches.sort((a, b) => Number(b.id) - Number(a.id));
    const run = matches[0];
    return {
      label,
      id: typeof run?.id === 'number' ? run.id : undefined,
      result: run ? String(run.conclusion ?? run.status) : 'no run for this SHA',
      url: typeof run?.html_url === 'string' ? run.html_url : '',
    };
  });
}

const blocked = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
]);

/** @param {unknown} response */
export function blockingJobs(response) {
  if (!isRecord(response) || !Array.isArray(response.jobs)) throw new Error('Invalid job list');
  return response.jobs
    .filter(isRecord)
    .flatMap((job) =>
      typeof job.name === 'string' &&
      typeof job.conclusion === 'string' &&
      blocked.has(job.conclusion)
        ? [
            job.name +
              ' (' +
              job.conclusion +
              ')' +
              (typeof job.url === 'string' ? ' ' + job.url : ''),
          ]
        : [],
    );
}

if (isMain(import.meta.url)) {
  /** @param {string} command @param {string[]} args */
  const read = (command, args) =>
    execFileSync(command, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  const repo = read('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
  const sha = read('git', ['rev-parse', '--verify', 'HEAD']);
  /** @type {unknown} */
  const pkg = JSON.parse(read('git', ['show', 'HEAD:apps/desktop/package.json']));
  if (!isRecord(pkg) || typeof pkg.version !== 'string')
    throw new Error('Missing committed desktop version');
  const tag = 'v' + pkg.version;
  const dirty = read('git', ['status', '--porcelain']);
  console.log(repo + ' ' + tag + ' @ ' + sha);
  if (dirty) console.log('Local edits are outside the commit shown below.');
  /** @type {unknown} */
  const pages = JSON.parse(
    read('gh', [
      'api',
      '--paginate',
      '--slurp',
      'repos/' + repo + '/actions/runs?head_sha=' + sha + '&per_page=100',
    ]),
  );
  if (!Array.isArray(pages) || !pages.every((p) => isRecord(p) && Array.isArray(p.workflow_runs)))
    throw new Error('Invalid workflow run pages');
  const runs = pages.flatMap((/** @type {unknown} */ p) =>
    isRecord(p) && Array.isArray(p.workflow_runs) ? p.workflow_runs.filter(isRecord) : [],
  );
  const snapshot = releaseStages({ workflow_runs: runs }, sha, repo, tag);
  for (const { label, id, result, url } of snapshot) {
    console.log(label.padEnd(24) + ' ' + result.padEnd(22) + ' ' + url);
    if (
      id !== undefined &&
      (result === 'in_progress' || result === 'queued' || blocked.has(result))
    ) {
      const jobs = blockingJobs(
        JSON.parse(read('gh', ['run', 'view', String(id), '--repo', repo, '--json', 'jobs'])),
      );
      for (const job of jobs) console.log('  ' + job);
    }
  }
  const signing = snapshot.find((stage) => stage.label === 'Tagged release');
  if (signing?.id !== undefined && signing.result === 'waiting') {
    /** @type {unknown} */
    const deployments = JSON.parse(
      read('gh', [
        'api',
        'repos/' + repo + '/actions/runs/' + String(signing.id) + '/pending_deployments',
      ]),
    );
    if (!Array.isArray(deployments)) throw new Error('Invalid pending deployment list');
    if (
      deployments
        .filter(isRecord)
        .some((d) => isRecord(d.environment) && d.environment.name === 'release')
    )
      console.log('Maintainer approval is open: ' + signing.url);
  }
}
