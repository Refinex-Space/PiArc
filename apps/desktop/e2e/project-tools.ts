import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ElectronApplication, Page } from '@playwright/test';

import { desktopDir } from './app.js';
import {
  focusMain,
  makeWorkspace,
  openFolder,
  startSession,
  test as sessions,
} from './sessions.js';
import { prefer } from './t19.js';

const run = promisify(execFile);
interface GitPaths {
  candidate: string;
  empty: string;
  exposeExistingGit(): Promise<void>;
}

export const gitSetupTest = sessions.extend<{ gitPaths: GitPaths }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright fixture arguments use destructuring.
  gitPaths: async ({}, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'piarc git handoff '));
    const visible = path.join(root, 'available');
    const windows = process.platform === 'win32';
    const installed = windows
      ? (await run('where.exe', ['git.exe'])).stdout.trim().split(/\r?\n/u)[0]
      : '/usr/bin/git';
    if (!installed) throw new Error('The handoff fixture needs a real Git installation');
    try {
      await use({
        empty: root,
        candidate: path.join(visible, path.basename(installed)),
        async exposeExistingGit() {
          await symlink(path.dirname(installed), visible, windows ? 'junction' : 'dir');
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  appEnv: async ({ gitPaths, appEnv }, use) => {
    await use({
      ...appEnv,
      PIARC_TEST_TOOLCHAIN_PATH: gitPaths.empty,
      PIARC_TEST_GIT_DISCOVERY_PATH: gitPaths.candidate,
    });
  },
});

export async function openWheelProject(app: ElectronApplication, page: Page, workspaces: string) {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, 'wheel 依赖', {
    '.piarc/settings.json': JSON.stringify({
      permissions: { allow: ['Bash(sh verify-package.sh)'] },
    }),
    'verify-package.sh': [
      'if [ -f .venv/Scripts/python.exe ]; then exec .venv/Scripts/python.exe -I check-project.py; fi',
      'exec .venv/bin/python -I check-project.py',
    ].join('\n'),
    'check-project.py': [
      'from importlib.metadata import version',
      'from pathlib import Path',
      'import project_probe',
      'assert project_probe.answer() == 42',
      'Path("project-wheel-result.txt").write_text(version("project_probe"), encoding="utf-8")',
    ].join('\n'),
  });
  const python = process.platform === 'win32' ? 'python' : 'python3';
  await run(python, ['-I', '-m', 'venv', '--without-pip', '.venv'], { cwd: ws });
  const generator = path.resolve(
    desktopDir,
    '../../crates/piarc-testkit/tests/sessions/git/h11-wheel.py',
  );
  await run(python, ['-I', generator, ws], { cwd: ws });
  const interpreter = path.join(
    ws,
    '.venv',
    ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']),
  );
  const before = await run(
    interpreter,
    ['-I', '-c', "from importlib.util import find_spec; print(find_spec('project_probe') is None)"],
    { cwd: ws },
  );
  if (before.stdout.trim() !== 'True')
    throw new Error('Fixture already contains the locked dependency');
  await openFolder(page, app, ws);
  await startSession(
    page,
    'Install the locked project dependency and run the original check.',
    'h11-wheel',
  );
  await focusMain(app);
  return { ws, interpreter };
}
