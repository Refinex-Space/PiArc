import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { gitSetupTest, openWheelProject } from './project-tools.js';
import { expect, test } from './sessions.js';
import { idle, openSession } from './t19.js';

gitSetupTest(
  'a manual Git handoff can be rechecked in the same conversation',
  async ({ app, page, workspaces, gitPaths }) => {
    await openSession(
      app,
      page,
      workspaces,
      'Git 手动准备',
      'h11-git-handoff',
      'Help me obtain the Git tool for this project.',
    );
    const card = page.getByTestId('preparation-card');
    await expect(card).toHaveAttribute('data-action', 'obtainGit');
    await idle(page);
    const guide = card.getByRole('link', { name: 'Official Git installation instructions' });
    await expect(guide).toHaveAttribute(
      'href',
      'https://git-scm.com/install/' + (process.platform === 'win32' ? 'windows' : 'mac'),
    );
    const before = await app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().length);
    const recheck = card.getByRole('button', { name: 'Check for Git again' });
    await recheck.focus();
    await page.keyboard.press('Enter');
    await expect(card.getByRole('status')).toContainText('still unavailable');
    await expect(card).toHaveAttribute('data-status', 'pending');
    await gitPaths.exposeExistingGit();
    await recheck.click();
    await expect(card).toHaveAttribute('data-status', 'succeeded');
    await expect(card.getByRole('status')).toContainText(/Git [0-9]+\./u);
    await expect(page.getByTestId('conversation')).toContainText(
      'The original task received the Git handoff result.',
    );
    expect(await app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().length)).toBe(
      before,
    );
  },
);

gitSetupTest(
  'declining the manual system step returns to the original task',
  async ({ app, page, workspaces }) => {
    await openSession(
      app,
      page,
      workspaces,
      'Git declined 目录',
      'h11-git-handoff',
      'Offer a Git setup plan for this checkout.',
    );
    const card = page.getByTestId('preparation-card');
    await card.getByRole('button', { name: 'Continue without Git' }).click();
    await expect(card).toHaveAttribute('data-status', 'declined');
    await expect(page.getByTestId('conversation')).toContainText(
      'The original task received the Git handoff result.',
    );
  },
);

test('the scoped wheel appears in the real project interpreter only after native consent', async ({
  app,
  page,
  workspaces,
}, info) => {
  const { ws, interpreter } = await openWheelProject(app, page, workspaces);
  const card = page.getByTestId('preparation-card');
  await expect(card).toHaveAttribute('data-action', 'installWheel');
  await idle(page);
  await card.locator('summary').click();
  await expect(card).toContainText('project_probe');
  const sha = (await readFile(path.join(ws, 'requirements.lock'), 'utf8'))
    .trim()
    .split('sha256:')
    .at(-1);
  if (!sha) throw new Error('Missing locked wheel digest');
  await expect(card).toContainText(sha);
  const review = card.getByRole('button', { name: 'Review package installation…' });
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await review.click();
  await expect
    .poll(() => app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().length))
    .toBe(1);
  expect(existsSync(path.join(ws, 'project-wheel-result.txt'))).toBe(false);
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await review.click();
  await expect(card).toHaveAttribute('data-status', 'succeeded');
  const shown = await app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().at(-1));
  expect(shown?.detail).toContain(sha);
  expect(shown?.detail).toContain(path.dirname(interpreter));
  await expect
    .poll(() => readFile(path.join(ws, 'project-wheel-result.txt'), 'utf8').catch(() => ''))
    .toBe('1.0.0');
  await card.screenshot({ path: info.outputPath('wheel-installed.png') });
});
