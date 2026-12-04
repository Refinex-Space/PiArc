import { expect, test } from './sessions.js';
import { test as toolchainTest } from './toolchain.js';
import { idle, openSession, prefer, requests, screenshots, send } from './t19.js';

test('goal contract waits for confirmation, executes once and requires the specified human review', async ({
  app,
  page,
  workspaces,
  mock,
}, info) => {
  const { id } = await openSession(
    app,
    page,
    workspaces,
    'goal',
    'goal-ui',
    'Prepare for the acceptance review.',
  );
  await idle(page);
  await send(page, '/goal Review the settings screen');
  const tray = page.getByTestId('goal-tray');
  await expect(tray).toContainText('Goal draft');
  await tray.getByRole('button', { name: 'Save goal' }).click();
  await tray.getByRole('button', { name: 'Confirm and start' }).click();
  await expect(tray).toContainText('Awaiting review', { timeout: 20000 });
  await expect.poll(async () => (await requests(mock, 'goal-ui')).length).toBe(2);
  await page.screenshot({ path: info.outputPath('awaiting-review.png') });
  await tray.getByRole('button', { name: 'Confirm criterion' }).click();
  await expect(tray).toContainText('Goal complete');
  await tray.getByRole('button', { name: 'View evidence' }).click();
  await expect(tray).toContainText('Collected v1');
  const details = await page.evaluate(
    async (id) =>
      JSON.parse(await window.piarc.goalRequest(id, '{"action":"get"}')) as {
        requests: number;
        tokens: number;
        turns: number;
      },
    id,
  );
  expect(details).toMatchObject({ requests: 1, tokens: 134, turns: 1 });
  await page.screenshot({ path: info.outputPath('completed.png') });
  await tray.screenshot({ path: info.outputPath('completed-tray.png') });
});
test('provider quota exhaustion shows account recovery in the transcript, including after reload', async ({
  app,
  page,
  workspaces,
}, info) => {
  await openSession(app, page, workspaces, 'provider quota', 'goal-quota', 'Check this connection');
  const card = page.getByTestId('error-card');
  await expect(card).toHaveAttribute('data-kind', 'quota');
  await expect(card.getByTestId('provider-settings')).toBeVisible();
  await expect(card.getByTestId('error-retry')).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: /^Check this connection/u }).click();
  await expect(page.getByTestId('error-title')).toHaveText('Provider quota exhausted');
  await page.screenshot({ path: info.outputPath('provider-quota.png') });
  await card.locator('.provider-state').screenshot({ path: info.outputPath('quota-card.png') });
});

test('strict local token budget refuses the request before dispatch and can be revised', async ({
  app,
  page,
  workspaces,
  mock,
}, info) => {
  await openSession(app, page, workspaces, 'strict budget', 'goal-ui', 'Prepare this session');
  await idle(page);
  await send(page, '/goal Review the tests');
  const tray = page.getByTestId('goal-tray');
  await tray.getByRole('checkbox', { name: 'Strict token limit' }).check();
  await tray.getByRole('button', { name: 'Save goal' }).click();
  await tray.getByRole('button', { name: 'Confirm and start' }).click();
  await expect(tray).toContainText('Goal budget reached');
  await expect(page.getByTestId('error-card')).toHaveAttribute('data-kind', 'goalStopped');
  expect(await requests(mock, 'goal-ui')).toHaveLength(1);
  await page.screenshot({ path: info.outputPath('strict-budget.png') });
  await tray.getByRole('button', { name: 'Edit goal' }).click();
  await tray.getByRole('checkbox', { name: 'Strict token limit' }).uncheck();
  await tray.getByRole('button', { name: 'Save goal' }).click();
  await expect(tray).toContainText('Goal paused');
  await tray.getByRole('button', { name: 'Resume goal', exact: true }).click();
  await expect(tray).toContainText('Awaiting review');
  expect(await requests(mock, 'goal-ui')).toHaveLength(2);
});

test('upstream quota blocks the goal and offers provider settings without automatically sending again', async ({
  app,
  page,
  workspaces,
  mock,
}, info) => {
  await openSession(
    app,
    page,
    workspaces,
    'goal and account',
    'goal-account',
    'Prepare this account',
  );
  await idle(page);
  await send(page, '/goal Review the API response');
  const tray = page.getByTestId('goal-tray');
  await tray.getByRole('button', { name: 'Save goal' }).click();
  await tray.getByRole('button', { name: 'Confirm and start' }).click();
  await expect(tray).toContainText('Goal blocked');
  await expect(tray).toContainText('Provider quota exhausted');
  await expect(page.getByTestId('error-card')).toHaveAttribute('data-kind', 'quota');
  expect(await requests(mock, 'goal-account')).toHaveLength(2);
  await page.screenshot({ path: info.outputPath('goal-and-provider-quota.png') });
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await expect(tray).toContainText('目标受阻');
  await expect(tray).toContainText('等待用量回执');
  await expect(page.getByTestId('error-title')).toHaveText('服务商额度已用尽');
  await screenshots(page, info, 'provider-quota-zh');
  expect(await requests(mock, 'goal-account')).toHaveLength(2);
});

test('user pause wins during a streamed goal request and no automatic continuation is sent', async ({
  app,
  page,
  workspaces,
  mock,
}, info) => {
  await openSession(app, page, workspaces, 'pause goal', 'goal-pause', 'Prepare the fixture');
  await idle(page);
  await send(page, '/goal Review the result');
  const tray = page.getByTestId('goal-tray');
  await tray.getByRole('button', { name: 'Save goal' }).click();
  await tray.getByRole('button', { name: 'Confirm and start' }).click();
  await expect(page.getByTestId('agent-message').last()).toContainText('Working');
  await tray.getByRole('button', { name: 'Pause goal', exact: true }).click();
  await expect(tray).toContainText('Goal paused');
  await expect(page.getByTestId('working-row')).toHaveCount(0);
  expect(await requests(mock, 'goal-pause')).toHaveLength(2);
  await page.screenshot({ path: info.outputPath('paused.png') });
});

test('two windows retain the newer accepted goal and keep a conflicting local edit available', async ({
  app,
  page,
  workspaces,
  mock,
}) => {
  const { id } = await openSession(
    app,
    page,
    workspaces,
    'two goal editors',
    'goal-ui',
    'Prepare review',
  );
  await idle(page);
  await send(page, '/goal Original objective');
  const first = page.getByTestId('goal-tray');
  await first.getByRole('button', { name: 'Save goal' }).click();
  const opened = app.waitForEvent('window');
  await page.evaluate((id) => window.piarc.openSessionWindow(id), id);
  const other = await opened;
  const second = other.getByTestId('goal-tray');
  await expect(second).toContainText('Original objective');
  await first.getByRole('button', { name: 'Edit goal' }).click();
  await first.getByRole('textbox', { name: 'Objective', exact: true }).fill('Local unsaved change');
  await second.getByRole('button', { name: 'Goal details' }).click();
  await second.getByRole('button', { name: 'Edit goal' }).click();
  await second
    .getByRole('textbox', { name: 'Objective', exact: true })
    .fill('Accepted in second window');
  await second.getByRole('button', { name: 'Save goal' }).click();
  await expect(second).toContainText('Accepted in second window');
  await first.getByRole('button', { name: 'Save goal' }).click();
  await expect(first.getByRole('alert')).toContainText('This goal changed');
  await expect(first.getByRole('textbox', { name: 'Objective', exact: true })).toHaveValue(
    'Local unsaved change',
  );
  await first.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(first).toContainText('Accepted in second window');
  expect(await requests(mock, 'goal-ui')).toHaveLength(1);
});

for (const verifies of [true, false]) {
  const scenario = verifies ? 'goal-machine-ui' : 'goal-stalled-ui';
  toolchainTest(
    `a claim without a receipt continues until ${verifies ? 'an approved runner proves completion' : 'three empty turns block the goal'}`,
    async ({ app, page, workspaces, mock, nodeFeed }, info) => {
      const { id } = await openSession(
        app,
        page,
        workspaces,
        'goal proof',
        scenario,
        'Verify the suite.',
        {
          '.nvmrc': nodeFeed.version,
          'refresh.test.cjs':
            "require('node:test')('refresh', () => require('node:assert/strict').equal(2+2, 4));",
        },
      );
      if (verifies) {
        const preparation = page.getByTestId('preparation-card');
        await expect(preparation).toHaveAttribute('data-status', 'pending');
        await idle(page);
        await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
        await preparation.getByRole('button', { name: 'Review installation…' }).click();
        await expect(preparation).toHaveAttribute('data-status', 'succeeded');
      }
      await idle(page);
      await send(page, '/goal Pass the refresh suite');
      const tray = page.getByTestId('goal-tray');
      await tray.getByLabel('Verification method').selectOption('nodeTest');
      await tray
        .getByLabel('Test command')
        .fill('node --test --test-reporter=tap refresh.test.cjs');
      await tray.getByRole('button', { name: 'Save goal' }).click();
      await tray.getByRole('button', { name: 'Confirm and start' }).click();
      const state = async () =>
        page.evaluate(
          async (session) =>
            JSON.parse(await window.piarc.goalRequest(session, '{"action":"get"}')) as {
              status: string;
              revision: number;
              turns: number;
              requests: number;
              emptyTurns: number;
              findings: { source: string; evidenceIds: string[] }[];
            },
          id,
        );
      if (verifies) {
        await expect(tray).toContainText('Awaiting approval', { timeout: 20000 });
        expect(await state()).toMatchObject({
          status: 'awaitingApproval',
          revision: 1,
          turns: 2,
          findings: [],
        });
        await expect.poll(async () => (await requests(mock, scenario)).length).toBe(4);
        await page.screenshot({ path: info.outputPath('real-runner-approval.png') });
        await page.getByRole('button', { name: 'Allow once', exact: true }).click();
        await expect(tray).toContainText('Goal complete', { timeout: 20000 });
        const goal = await state();
        expect(goal).toMatchObject({
          status: 'completed',
          turns: 2,
          requests: 3,
          findings: [{ source: 'nodeTest' }],
        });
        expect(goal.findings[0]?.evidenceIds).toHaveLength(1);
      } else {
        await expect(tray).toContainText('Goal blocked', { timeout: 20000 });
        expect(await state()).toMatchObject({
          status: 'blocked',
          turns: 3,
          requests: 3,
          emptyTurns: 3,
          findings: [],
        });
        await send(page, '/goal status');
        await expect(tray).toContainText('Three consecutive turns');
      }
      await expect.poll(async () => (await requests(mock, scenario)).length).toBe(verifies ? 5 : 4);
      await page.screenshot({
        path: info.outputPath(verifies ? 'verified-runner.png' : 'no-progress.png'),
      });
    },
  );
}
