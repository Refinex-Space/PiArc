import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { expect } from './sessions.js';
import { idle, openSession, requests } from './t19.js';
import { test } from './toolchain.js';

for (const shouldPass of [true, false]) {
  test(`the approved private Node runs the original project test, which ${shouldPass ? 'passes' : 'fails'}`, async ({
    app,
    page,
    workspaces,
    nodeFeed,
    mock,
    userDataDir,
  }, info) => {
    const scenario = 'h10-node-test';
    const { ws } = await openSession(
      app,
      page,
      workspaces,
      'private Node 工程',
      scenario,
      'Run the original project test using its declared Node version.',
      {
        '.nvmrc': nodeFeed.version,
        '.piarc/settings.json': JSON.stringify({
          permissions: { allow: ['Bash(node --test --test-reporter=tap original.test.cjs)'] },
        }),
        'original.test.cjs': [
          "const { test } = require('node:test');",
          "const assert = require('node:assert/strict');",
          "const fs = require('node:fs');",
          "test('original engineering check', () => {",
          "  fs.writeFileSync('actual-node.json', JSON.stringify({ path: process.execPath, version: process.versions.node }));",
          `  assert.equal(1, ${shouldPass ? '1' : '2'});`,
          '});',
        ].join('\n'),
      },
    );
    const card = page.getByTestId('preparation-card');
    await expect(card).toHaveAttribute('data-action', 'installNode');
    await idle(page);
    await expect(card).toContainText(nodeFeed.version);
    expect(nodeFeed.downloads).toBe(0);
    await card.locator('summary').click();
    await expect(card).toContainText(nodeFeed.sha256);
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
    const review = card.getByRole('button', { name: 'Review installation…' });
    await review.focus();
    await page.keyboard.press('Enter');
    await expect
      .poll(() => app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().length))
      .toBe(1);
    expect(nodeFeed.downloads).toBe(0);
    await expect(review).toBeEnabled();
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
    await review.click();
    await expect(card).toHaveAttribute('data-status', 'succeeded', { timeout: 30_000 });
    const receiptFile = path.join(ws, 'actual-node.json');
    await expect.poll(() => existsSync(receiptFile)).toBe(true);
    const actual: unknown = JSON.parse(await readFile(receiptFile, 'utf8'));
    if (
      !actual ||
      typeof actual !== 'object' ||
      !('path' in actual) ||
      typeof actual.path !== 'string' ||
      !('version' in actual)
    )
      throw new Error('Missing real Node process result');
    expect(actual.version).toBe(nodeFeed.version);
    const relative = path.relative(await realpath(userDataDir), await realpath(actual.path));
    expect(relative.split(path.sep)[0]).not.toBe('..');
    expect(path.isAbsolute(relative)).toBe(false);
    await expect
      .poll(async () => JSON.stringify((await requests(mock, scenario)).at(-1)?.body))
      .toContain(shouldPass ? '# pass 1' : '# fail 1');
    expect(nodeFeed.downloads).toBe(1);
    await card.screenshot({ path: info.outputPath('node-installation-receipt.png') });
  });
}

test('declining project Node leaves the distribution untouched', async ({
  app,
  page,
  workspaces,
  nodeFeed,
}) => {
  await openSession(
    app,
    page,
    workspaces,
    'decline Node',
    'h10-node-offer',
    'Offer the required Node version.',
    { '.nvmrc': nodeFeed.version },
  );
  const card = page.getByTestId('preparation-card');
  await card.getByRole('button', { name: 'Continue without installing' }).click();
  await expect(card).toHaveAttribute('data-status', 'declined');
  await expect(page.getByTestId('conversation')).toContainText(
    'The preparation result reached the original session.',
  );
  expect(nodeFeed.downloads).toBe(0);
});

test.describe('damaged distribution', () => {
  test.use({ corruptArchive: true });
  test('shows the integrity failure before activation', async ({
    app,
    page,
    workspaces,
    nodeFeed,
  }) => {
    await openSession(
      app,
      page,
      workspaces,
      'damaged Node',
      'h10-node-offer',
      'Prepare the required Node version.',
      { '.nvmrc': nodeFeed.version },
    );
    const card = page.getByTestId('preparation-card');
    await idle(page);
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
    await card.getByRole('button', { name: 'Review installation…' }).click();
    await expect(card).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
    await expect(card.getByRole('status')).toContainText('SHA-256');
    expect(nodeFeed.downloads).toBe(1);
  });
});
