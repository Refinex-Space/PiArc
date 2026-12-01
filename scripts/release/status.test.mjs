import { expect, it } from 'vitest';
import { blockingJobs, releaseStages } from './status.mjs';

it('reports only matching repository, commit, workflow and release event, including a newer failure', () => {
  const repo = 'test/PiArc',
    sha = 'a'.repeat(40);
  const published = {
    id: 1,
    path: '.github/workflows/release.yml',
    event: 'push',
    head_branch: 'v1.1.0',
    head_sha: sha,
    head_repository: { full_name: repo },
    conclusion: 'success',
    html_url: 'public',
  };
  const runs = [
    published,
    { ...published, id: 2, event: 'workflow_dispatch', html_url: 'rehearsal' },
    { ...published, id: 3, conclusion: null, status: 'waiting', html_url: 'approval' },
    { ...published, id: 4, event: 'workflow_dispatch', conclusion: 'failure', html_url: 'failure' },
    { ...published, id: 5, head_sha: 'b'.repeat(40) },
    { ...published, id: 6, head_repository: { full_name: 'fork/PiArc' } },
    { ...published, id: 8, head_branch: 'main' },
    { ...published, id: 7, path: '.github/workflows/other.yml' },
  ];
  const result = releaseStages({ workflow_runs: runs }, sha, repo, 'v1.1.0');
  expect(result.find((s) => s.label === 'Tagged release')).toMatchObject({
    result: 'waiting',
    url: 'approval',
  });
  expect(result.find((s) => s.label === 'Four-platform rehearsal')).toMatchObject({
    result: 'failure',
    url: 'failure',
  });
  expect(result.find((s) => s.label === 'Performance')?.result).toBe('no run for this SHA');
});

it('shows an already-failed platform while its sibling is still measuring', () => {
  expect(
    blockingJobs({
      jobs: [
        { name: 'macOS short', conclusion: 'failure', url: 'failed-job' },
        { name: 'macOS long', conclusion: '', status: 'in_progress' },
        { name: 'Windows short', conclusion: 'success' },
        { name: 'sign', conclusion: 'skipped' },
      ],
    }),
  ).toEqual(['macOS short (failure) failed-job']);
});
