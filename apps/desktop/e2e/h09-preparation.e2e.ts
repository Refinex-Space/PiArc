import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, test } from './sessions.js';
import { git } from './git.js';
import { idle, openSession, requests } from './t19.js';

for (const decision of ['approve', 'decline'] as const) {
  test(`an idle conversation can ${decision} one Git plan and continue the original task`, async ({
    app,
    page,
    workspaces,
    mock,
  }, info) => {
    const { ws } = await openSession(
      app,
      page,
      workspaces,
      `h09-${decision}`,
      'h09-preparation',
      'Track the draft in this directory.',
      { 'draft.txt': 'unfinished work' },
    );
    const card = page.getByTestId('preparation-card');
    await expect(card).toHaveAttribute('data-status', 'pending', { timeout: 30_000 });
    await idle(page);
    expect(existsSync(path.join(ws, '.git'))).toBe(false);
    await expect(card).toContainText(ws);
    await expect(card.getByRole('button', { name: 'Review initialization…' })).toBeEnabled();
    await page.screenshot({ path: info.outputPath('preparation-pending.png') });
    if (decision === 'approve') {
      await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
      const review = card.getByRole('button', { name: 'Review initialization…' });
      await review.focus();
      await page.keyboard.press('Enter');
      await expect
        .poll(() => app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().length))
        .toBe(1);
      expect(existsSync(path.join(ws, '.git'))).toBe(false);
      await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
      await review.click();
      await expect(card).toHaveAttribute('data-status', 'succeeded');
      expect((await git(ws, 'status', '--porcelain', '--', 'draft.txt')).trim()).toBe(
        '?? draft.txt',
      );
      const shown = await app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().at(-1));
      expect(shown?.detail).toContain(ws);
    } else {
      const decline = card.getByRole('button', { name: 'Continue without Git' });
      await decline.focus();
      await page.keyboard.press('Space');
      await expect(card).toHaveAttribute('data-status', 'declined');
      expect(existsSync(path.join(ws, '.git'))).toBe(false);
    }
    await expect
      .poll(async () => JSON.stringify((await requests(mock, 'h09-preparation')).at(-1)?.body))
      .toContain('preparationResult');
    await expect(page.getByTestId('conversation')).toContainText('Resumed the original draft task');
    expect(await readFile(path.join(ws, 'draft.txt'), 'utf8')).toBe('unfinished work');
    await page.screenshot({ path: info.outputPath(`preparation-${decision}.png`) });
  });
}

test('the owning turn can decline its plan while an independent question is still open', async ({
  app,
  page,
  workspaces,
  mock,
}) => {
  const { ws } = await openSession(
    app,
    page,
    workspaces,
    'h09-own-busy',
    'h09-preparation-busy',
    'Offer to track the draft and ask which file to edit.',
  );
  const question = page.locator('[data-approval-card="question"]');
  await expect(question).toBeVisible();
  const card = page.getByTestId('preparation-card');
  await expect(card).toHaveAttribute('data-status', 'pending');
  await expect(card.getByRole('button', { name: 'Review initialization…' })).toBeDisabled();
  const decline = card.getByRole('button', { name: 'Continue without Git' });
  await expect(decline).toBeEnabled();
  await decline.click();
  await expect(card).toHaveAttribute('data-status', 'declined');
  expect(existsSync(path.join(ws, '.git'))).toBe(false);
  await question.getByRole('radio', { name: /Notes/u }).check();
  await question.getByTestId('question-submit').click();
  await expect
    .poll(async () => JSON.stringify((await requests(mock, 'h09-preparation-busy')).at(-1)?.body))
    .toContain('preparationResult');
  await expect(page.getByTestId('conversation')).toContainText('Continued without Git.');
});
