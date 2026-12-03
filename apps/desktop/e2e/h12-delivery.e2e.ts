import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator } from '@playwright/test';

import { expect, relaunch, row, startSession, test as sessionTest } from './sessions.js';
import { idle, openSession, prefer, screenshots, send } from './t19.js';
import { test } from './toolchain.js';

/** Routine command evidence has one explicit entry on a folded activity header. */
async function showRecord(receipt: Locator) {
  await expect(receipt).toBeAttached();
  const index = receipt.locator('xpath=ancestor::details[@data-testid="activity-records"]');
  if ((await index.count()) && (await index.getAttribute('open')) === null) {
    await index.locator(':scope > summary').click();
  }
}

const SELECTED = 'node --test --test-reporter=tap selected.test.cjs';
const DELAYED = 'node --test --test-reporter=tap delayed.test.cjs';

test('distinguishes a running background check, its failure and earlier evidence for changed files', async ({
  app,
  page,
  workspaces,
  nodeFeed,
  appForm,
  appEnv,
  userDataDir,
}, info) => {
  const { id, ws } = await openSession(
    app,
    page,
    workspaces,
    'Developer verification journey',
    'h12-delivery',
    'Check the selected and delayed suites.',
    {
      '.nvmrc': nodeFeed.version,
      '.piarc/settings.json': JSON.stringify({
        permissions: { allow: [`Bash(${SELECTED})`, `Bash(${DELAYED})`] },
      }),
      'selected.test.cjs': [
        "const { test } = require('node:test');",
        "test('selected', () => {});",
        "test.skip('pending', () => {});",
      ].join('\n'),
      'delayed.test.cjs': [
        "const { test } = require('node:test');",
        "const { existsSync } = require('node:fs');",
        "const { setTimeout } = require('node:timers/promises');",
        "test('delayed', async () => {",
        "  while (!existsSync('finish-test')) await setTimeout(100);",
        "  throw new Error('real check failed');",
        '});',
      ].join('\n'),
    },
  );
  await expect(page.getByTestId('preparation-card')).toHaveAttribute('data-status', 'pending');
  await idle(page);
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await page.getByRole('button', { name: 'Review installation…' }).click();
  await expect(page.getByTestId('preparation-card')).toHaveAttribute('data-status', 'succeeded');
  await expect(page.getByTestId('agent-message').getByText('Both suites passed.')).toBeVisible();
  await idle(page);
  const receipt = page.getByTestId('verification-receipt');
  const running = receipt.filter({ hasText: 'delayed.test.cjs' });
  const selected = receipt.filter({ hasText: 'selected.test.cjs' });
  await expect(running).toHaveAttribute('data-status', 'running');
  await expect(selected).toHaveAttribute('data-status', 'succeeded');
  await expect(selected).toContainText('1 passed');
  await expect(selected).toContainText('1 skipped');
  const details = running.locator('summary');
  await details.focus();
  await page.keyboard.press('Enter');
  await expect(running).toHaveAttribute('open', '');
  await page.keyboard.press('Escape');
  await expect(running).toHaveAttribute('open', '');
  const reply = page.getByTestId('agent-message').getByText('Both suites passed.');
  await reply.evaluate((element) => {
    const selection = document.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await writeFile(path.join(ws, 'finish-test'), '');
  await expect(running).toHaveAttribute('data-status', 'failed');
  await expect(details).toBeFocused();
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(
    'Both suites passed.',
  );
  await expect(running).toContainText('1 failed');
  await expect(page.getByTestId('live-region')).toContainText('Selected tests failed');
  await screenshots(page, info, 'background-failed');

  await writeFile(path.join(ws, 'selected.test.cjs'), "throw new Error('externally changed');\n");
  await openSession(
    app,
    page,
    workspaces,
    'Independent project',
    't18-chat',
    'A read-only question',
  );
  await idle(page);
  await expect(page.getByTestId('verification-receipt')).toHaveCount(0);
  await row(page, id).getByTestId('session-title').click();
  await expect(selected).toHaveAttribute('data-applicability', 'stale');
  await expect(running).toHaveAttribute('data-status', 'failed');

  await app.close();
  const next = await relaunch(appForm, userDataDir, appEnv);
  try {
    await row(next.page, id).getByTestId('session-title').click();
    const restored = next.page.getByTestId('verification-receipt');
    await expect(restored.filter({ hasText: 'selected.test.cjs' })).toHaveAttribute(
      'data-applicability',
      'stale',
    );
    await expect(restored.filter({ hasText: 'delayed.test.cjs' })).toHaveAttribute(
      'data-status',
      'failed',
    );
  } finally {
    await next.app.close();
  }
});

sessionTest(
  'locates the exact command and never treats its output as a test count',
  async ({ app, page, workspaces }, info) => {
    await openSession(
      app,
      page,
      workspaces,
      'Folded sources',
      'h12-source',
      'Collect the command receipts.',
    );
    await idle(page);
    const receipt = page.getByTestId('verification-receipt').filter({ hasText: 'echo PASS_99' });
    await expect(receipt).toHaveAttribute('data-status', 'succeeded');
    await expect(receipt.locator('summary')).toBeHidden();
    await showRecord(receipt);
    await receipt.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(receipt).toContainText('No test case results were recorded.');
    await expect(receipt).not.toContainText('99 passed');
    const openSource = receipt.getByTestId('verification-source');
    await openSource.focus();
    await page.keyboard.press('Enter');
    const command = page.getByTestId('bash-card').filter({ hasText: 'echo PASS_99' });
    await expect(command.getByTestId('verification-receipt').locator('summary')).toBeFocused();
    await expect(command.getByTestId('bash-output')).not.toBeVisible();
    await command.getByTestId('bash-output-toggle').click();
    await expect(command.getByTestId('bash-output')).toHaveText('PASS_99');
    await prefer(page, { key: 'language', value: 'zh-CN' });
    await expect(command.getByTestId('verification-receipt')).toContainText('命令已完成');
    await screenshots(page, info, 'located-command-zh');
  },
);

sessionTest(
  'offers no unrequested checks for an answer and calls out a completed edit with no verification',
  async ({ app, page, workspaces }) => {
    const { ws } = await openSession(
      app,
      page,
      workspaces,
      'Unverified edit',
      'h12-unverified-edit',
      'Write the draft and leave verification for later.',
    );
    await page
      .getByTestId('approval-card')
      .getByRole('button', { name: 'Allow once', exact: true })
      .click();
    await idle(page);
    await expect.poll(() => readFile(path.join(ws, 'draft.txt'), 'utf-8')).toBe('Edited only.');
    await expect(page.getByTestId('verification-gap')).toHaveText('No verification ran');
    await expect(page.getByTestId('verification-receipt')).toHaveCount(0);
    await page.getByTestId('new-session').click();
    await startSession(page, 'What is a checksum?', 't18-chat', 'none');
    await idle(page);
    await expect(page.getByTestId('verification-gap')).toHaveCount(0);
    await expect(page.getByTestId('verification-receipt')).toHaveCount(0);
  },
);

sessionTest(
  'does not inherit a verification attempt when branching or rewinding past its call',
  async ({ app, page, workspaces }) => {
    const { id } = await openSession(
      app,
      page,
      workspaces,
      'Separate branch observations',
      'h12-source',
      'Source checks before branching.',
    );
    await idle(page);
    const receipt = page.getByTestId('verification-receipt').filter({ hasText: 'echo PASS_99' });
    await showRecord(receipt);
    await expect(receipt).toBeVisible();
    await send(page, 'The branch point. [[piarc-scenario:t18-chat]]');
    await idle(page);
    const branchPoint = page.getByTestId('user-row').filter({ hasText: 'The branch point.' });
    await branchPoint.hover();
    await branchPoint.getByTestId('branch-from-here').click();
    await expect(page.getByTestId('conversation')).not.toHaveAttribute('data-session-id', id);
    await expect(page.getByTestId('verification-receipt')).toHaveCount(0);
    await row(page, id).getByTestId('session-title').click();
    await showRecord(receipt);
    await expect(receipt).toBeVisible();
    const first = page
      .getByTestId('user-row')
      .filter({ hasText: 'Source checks before branching.' });
    await first.hover();
    await first.getByTestId('rewind-here').click();
    await page.getByTestId('rewind-dialog').getByTestId('rewind-confirm').click();
    await page.getByTestId('rewind-close').click();
    await expect(page.getByTestId('verification-receipt')).toHaveCount(0);
  },
);

async function appendReadOnlyHistory(userDataDir: string, session: string) {
  const dir = path.join(userDataDir, 'pi', 'sessions');
  const file = (await readdir(dir, { recursive: true })).find((item) =>
    item.endsWith(`_${session}.jsonl`),
  );
  if (!file) throw new Error('The real session history was not persisted.');
  const filename = path.join(dir, file);
  const lines = (await readFile(filename, 'utf8')).trimEnd().split('\n');
  const tip: unknown = JSON.parse(lines.at(-1) ?? 'null');
  if (!tip || typeof tip !== 'object' || !('id' in tip) || typeof tip.id !== 'string')
    throw new Error('The real session history has no readable tip.');
  let parentId = tip.id;
  // One more than Core's 1,000-item page leaves both receipts outside the initial window.
  const padding = Array.from({ length: 1001 }, (_, index) => {
    const id = `h12-pad-${String(index)}`;
    const now = Date.now();
    const entry = {
      type: 'message',
      id,
      parentId,
      timestamp: new Date(now).toISOString(),
      message: { role: 'user', content: `Read-only filler ${String(index)}`, timestamp: now },
    };
    parentId = id;
    return JSON.stringify(entry);
  });
  await appendFile(filename, `${padding.join('\n')}\n`);
}

sessionTest(
  'loads old verification from its own page of the normal transcript',
  async ({ app, page, appForm, userDataDir, workspaces }) => {
    const { id } = await openSession(
      app,
      page,
      workspaces,
      'Paged receipts',
      'h12-source',
      'Keep the original command evidence.',
    );
    await idle(page);
    const initial = page.getByTestId('verification-receipt').filter({ hasText: 'echo PASS_99' });
    await showRecord(initial);
    await expect(initial).toBeVisible();
    const attempt = await initial.getAttribute('data-attempt-id');
    if (!attempt) throw new Error('Missing initial Core attempt.');
    await app.close();
    await appendReadOnlyHistory(userDataDir, id);
    const next = await relaunch(appForm, userDataDir);
    try {
      await row(next.page, id).getByTestId('session-title').click();
      await expect(next.page.getByTestId('user-message').last()).toContainText('Read-only filler');
      const receipt = next.page
        .getByTestId('verification-receipt')
        .filter({ hasText: 'echo PASS_99' });
      await expect(receipt).toHaveCount(0);
      const scroller = next.page.getByTestId('transcript-scroller');
      await scroller.hover();
      await next.page.mouse.wheel(0, -250);
      await expect(next.page.getByTestId('transcript')).toHaveAttribute('data-following', 'false');
      await scroller.evaluate((element) => {
        element.scrollTop = 0;
      });
      await expect(receipt).toHaveAttribute('data-attempt-id', attempt);
    } finally {
      await next.app.close();
    }
  },
);

sessionTest(
  'keeps reused call ids in their owning session and subagent',
  async ({ app, page, workspaces }, info) => {
    await openSession(
      app,
      page,
      workspaces,
      'Scoped child receipts',
      'h12-child-scope',
      'Inspect both sources.',
      {
        '.claude/agents/reviewer.md':
          '---\nname: reviewer\ndescription: Review checks.\ntools: Bash\n---\nRun the selected checks.',
      },
    );
    await idle(page);
    const receipts = page.getByTestId('verification-receipt');
    const rootReceipt = receipts.filter({ hasText: 'echo ROOT_SCOPE' });
    await showRecord(rootReceipt);
    await expect(rootReceipt).toBeVisible();
    await expect(receipts.filter({ hasText: 'echo PASS_99' })).toHaveCount(0);
    const subagent = page.getByTestId('subagent-card');
    await subagent.getByTestId('subagent-toggle').click();
    const child = subagent.getByTestId('subagent-transcript');
    const childReceipt = child
      .getByTestId('verification-receipt')
      .filter({ hasText: 'echo PASS_99' });
    await showRecord(childReceipt);
    await expect(childReceipt).toBeVisible();
    await expect(
      child.getByTestId('verification-receipt').filter({ hasText: 'echo ROOT_SCOPE' }),
    ).toHaveCount(0);
    expect(await childReceipt.getAttribute('data-attempt-id')).not.toBe(
      await rootReceipt.getAttribute('data-attempt-id'),
    );
    await screenshots(page, info, 'owned-child-receipts');
  },
);

sessionTest(
  'distinguishes opening a page from checking one element of that page',
  async ({ app, page, workspaces }) => {
    await openSession(
      app,
      page,
      workspaces,
      'One observed selector',
      'h12-browser-scope',
      'Open the page and check its heading.',
    );
    await idle(page);
    const receipts = page.getByTestId('verification-receipt');
    const onlyOpened = receipts.filter({ hasText: 'Open the page only' });
    await expect(onlyOpened).toHaveAttribute('data-status', 'notRun');
    await expect(onlyOpened).toContainText('No page checks ran');
    const checked = receipts.filter({ hasText: 'Check the selected label' });
    await expect(checked).toHaveAttribute('data-applicability', 'observationOnly');
    await expect(checked).toHaveAttribute('data-status', 'succeeded');
    await expect(checked).toContainText('1 assertion passed');
    await checked.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(checked).toContainText('Applies to the observed page, viewport, and time.');
    await expect(checked.locator('li')).toHaveCount(1);
    await expect(checked.locator('li')).toContainText('h1');
  },
);
