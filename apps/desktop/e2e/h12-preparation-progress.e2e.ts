import { expect } from './sessions.js';
import { idle, openSession } from './t19.js';
import { test } from './toolchain.js';

test('the preparation card shows dispatch only while the approved distribution is in flight', async ({
  app,
  page,
  workspaces,
  nodeFeed,
}, info) => {
  const { id } = await openSession(
    app,
    page,
    workspaces,
    'Node transfer 工程',
    'h10-node-offer',
    'Prepare the runtime for the project.',
    { '.nvmrc': nodeFeed.version },
  );
  const card = page.getByTestId('preparation-card');
  await expect(card).toHaveAttribute('data-action', 'installNode');
  await idle(page);
  const transfer = nodeFeed.holdResponse();
  try {
    expect(nodeFeed.downloads).toBe(0);
    const review = card.getByRole('button', { name: 'Review installation…' });
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
    await review.click();
    await expect
      .poll(() => app.evaluate(() => globalThis.__piarcTestHooks?.confirmations().length))
      .toBe(1);
    await expect(card).toHaveAttribute('data-status', 'pending');
    expect(nodeFeed.downloads).toBe(0);
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
    await review.click();
    await expect.poll(() => nodeFeed.downloads).toBe(1);
    const current: unknown = JSON.parse(
      await page.evaluate((session) => window.piarc.git(session, { op: 'preparation' }), id),
    );
    expect(current).toMatchObject({ result: { action: 'installNode', status: 'dispatching' } });
    await expect(card).toHaveAttribute('data-status', 'dispatching');
    await expect(card.getByRole('status')).toContainText('preparing the project executable');
    await expect(review).toHaveCount(0);
    await card.screenshot({ path: info.outputPath('node-transfer-in-progress.png') });
  } finally {
    transfer();
  }
  await expect(card).toHaveAttribute('data-status', 'succeeded', { timeout: 30_000 });
  await expect(page.getByTestId('conversation')).toContainText(
    'The preparation result reached the original session.',
  );
  expect(nodeFeed.downloads).toBe(1);
});
