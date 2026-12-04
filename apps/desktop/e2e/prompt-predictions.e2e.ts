import AxeBuilder from '@axe-core/playwright';
import type { SessionUsage } from '@piarc/protocol';
import { expect, row, test } from './sessions.js';
import { openSettings } from './settings-panel.js';
import { writeFile } from 'node:fs/promises';
import { idle, openSession, prefer, requests } from './t19.js';

const scenario = 'prompt-prediction';
const question = 'Fix the issue and verify it with integration tests.';
const candidate = 'Run the integration tests.';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

test('a settled turn offers an editable prediction without sending or exposing tools', async ({
  app,
  page,
  mock,
  workspaces,
}, info) => {
  const { id } = await openSession(app, page, workspaces, 'predictions', scenario, question);
  const editor = page.getByTestId('composer-input');
  const ghost = editor.locator('.composer-prediction');
  await expect(ghost).toContainText(candidate);
  await editor.focus();
  await page.keyboard.press('Enter');
  await expect(ghost).toBeVisible();
  expect(await requests(mock, scenario)).toHaveLength(2);
  const accounting = JSON.parse(
    await page.evaluate((session) => window.piarc.sessionUsage(session), id),
  ) as SessionUsage;
  expect(
    accounting.auxiliary?.find((item) => item.purpose === 'promptPrediction')?.tokens,
  ).toMatchObject({ requests: 1, input: 88, output: 6 });
  const prediction = (await requests(mock, scenario))[1];
  expect(prediction?.body.tools ?? []).toEqual([]);
  expect(prediction?.body.max_tokens).toBe(80);
  expect(prediction?.body.messages).toHaveLength(1);
  expect(JSON.stringify(prediction?.body)).not.toContain('cache_control');
  expect(prediction?.body).not.toHaveProperty('previous_response_id');
  await page.screenshot({ path: info.outputPath('prediction.png') });
  await page.keyboard.press('Tab');
  await expect(ghost).toHaveCount(0);
  await expect(editor).toHaveText(candidate);
  expect(await requests(mock, scenario)).toHaveLength(2);
  await page.keyboard.press(mod + '+z');
  await expect(editor).toHaveText('');
  await page.keyboard.press(mod + '+Shift+z');
  await expect(editor).toHaveText(candidate);
  await page.keyboard.type(' Use the local fixture.');
  await page.keyboard.press('Enter');
  await idle(page);
  await expect.poll(async () => (await requests(mock, scenario)).length).toBe(3);
  const final = (await requests(mock, scenario))[2];
  expect(JSON.stringify(final?.body.messages)).toContain('Use the local fixture.');
  expect(JSON.stringify(final?.body.messages)).not.toContain('recentUsers');
  await openSettings(page);
  const panel = page.getByTestId('prediction-stats');
  await panel.locator('summary').click();
  for (const metric of ['displayed', 'accepted', 'sent'])
    await expect(panel.getByTestId('prediction-stat-' + metric)).toHaveText('1');
  const clipboard = await page.evaluateHandle(() => {
    const copy = { text: '' };
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: (text: string) => {
        copy.text = text;
        return Promise.resolve();
      },
    });
    return copy;
  });
  await panel.getByRole('button', { name: 'Copy diagnostics' }).click();
  await expect(panel.getByRole('status')).toHaveText('Diagnostics copied');
  const report = await clipboard.evaluate((value) => value.text);
  const stats: unknown = JSON.parse(report);
  expect(stats).toMatchObject({
    accepted: 1,
    sent: 1,
    editedBeforeSend: 1,
    undone: 1,
    redone: 1,
    displayed: 1,
  });
  await writeFile(info.outputPath('local-metrics.json'), report);
  await panel.getByRole('button', { name: 'Clear local statistics' }).click();
  await expect(panel.locator('summary')).toContainText('No activity in this window');
  await expect(panel.getByRole('button', { name: 'Clear local statistics' })).toBeDisabled();
});

test('real input and a disabled preference leave the editor in control', async ({
  app,
  page,
  mock,
  workspaces,
}) => {
  await prefer(page, { key: 'promptPredictions', value: true });
  await openSession(app, page, workspaces, 'prediction dismissal', scenario, question);
  const editor = page.getByTestId('composer-input');
  const ghost = editor.locator('.composer-prediction');
  await expect(ghost).toBeVisible();
  await editor.focus();
  await page.keyboard.type('My own draft');
  await expect(ghost).toHaveCount(0);
  await expect(editor).toHaveText('My own draft');
  await prefer(page, { key: 'promptPredictions', value: false });
  await page.keyboard.press(mod + '+a');
  await page.keyboard.press('Backspace');
  await expect(editor).toHaveText('');
  await expect(ghost).toHaveCount(0);
  expect(await requests(mock, scenario)).toHaveLength(2);
});

for (const action of ['type', 'attachment', 'ime', 'disable', 'new-session', 'rewind'] as const) {
  test(`in-flight result stays discarded after ${action}`, async ({
    app,
    page,
    mock,
    workspaces,
  }) => {
    await prefer(page, { key: 'promptPredictions', value: true });
    const delayed = scenario + '-delayed';
    const { id } = await openSession(app, page, workspaces, action, delayed, question);
    await expect.poll(async () => (await requests(mock, delayed)).length).toBe(2);
    const editor = page.getByTestId('composer-input');
    await editor.focus();
    switch (action) {
      case 'type':
        await page.keyboard.type('Use my input instead');
        break;
      case 'attachment':
        await page.locator('.composer input[type=file]').setInputFiles({
          name: 'example.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('fixture'),
        });
        await expect(page.getByTestId('pending-attachment')).toBeVisible();
        break;
      case 'ime':
        await editor.dispatchEvent('compositionstart', { data: 'に' });
        expect(
          await editor.evaluate((el) =>
            el.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: 'Tab',
                isComposing: true,
                bubbles: true,
                cancelable: true,
              }),
            ),
          ),
        ).toBe(true);
        await editor.dispatchEvent('compositionend', { data: 'に' });
        break;
      case 'disable':
        await prefer(page, { key: 'promptPredictions', value: false });
        break;
      case 'new-session':
        await page.keyboard.press(mod + '+n');
        await expect(page.getByTestId('home-input')).toBeVisible();
        break;
      case 'rewind': {
        const target = page.getByTestId('user-row').filter({ hasText: question }).first();
        await target.hover();
        await target.getByTestId('rewind-here').click();
        const dialog = page.getByTestId('rewind-dialog');
        await expect(dialog).toBeVisible();
        await dialog.getByTestId('rewind-confirm').click();
        await expect(dialog.getByTestId('rewind-report')).toHaveAttribute('data-completed', 'true');
        break;
      }
    }
    // Observe beyond the scripted response, rather than passing while the request is still pending.
    const until = Date.now() + 2400;
    do {
      await expect(page.locator('.composer-prediction')).toHaveCount(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < until);
    if (action === 'type') await expect(editor).toHaveText('Use my input instead');
    if (action === 'new-session')
      await expect(page.locator(`[data-session-id="${id}"] .composer-prediction`)).toHaveCount(0);
  });
}

for (const failure of ['timeout', 'rate'] as const) {
  test(`${failure} leaves a usable composer without automatic retries`, async ({
    app,
    page,
    mock,
    workspaces,
  }) => {
    await prefer(page, { key: 'promptPredictions', value: true });
    const selected = scenario + '-' + failure;
    await openSession(app, page, workspaces, failure, selected, question);
    await expect.poll(async () => (await requests(mock, selected)).length).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 4200));
    await expect(page.locator('.composer-prediction')).toHaveCount(0);
    await page.getByTestId('composer-input').fill('My draft');
    await expect(page.getByTestId('composer-input')).toHaveText('My draft');
    expect(await requests(mock, selected)).toHaveLength(2);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`${theme} prediction fits at zoom and leaves keyboard navigation available`, async ({
    app,
    page,
    workspaces,
  }, info) => {
    await prefer(page, { key: 'promptPredictions', value: true });
    await prefer(page, { key: 'appearance.theme', value: theme });
    await app.evaluate(({ BrowserWindow }, dark) => {
      const w = BrowserWindow.getAllWindows()[0];
      if (!w) throw new Error('Missing test window');
      w.setContentSize(dark ? 1000 : 1200, 800);
      w.webContents.setZoomFactor(dark ? 1.25 : 1);
    }, theme === 'dark');
    await openSession(app, page, workspaces, theme, scenario, question);
    const editor = page.getByTestId('composer-input');
    await expect(editor.locator('.composer-prediction')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: candidate })).toBeAttached();
    const audit = await new AxeBuilder({ page })
      .setLegacyMode(true)
      .include('.composer')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(audit.violations.map((v) => v.id)).toEqual([]);
    const image = await app.evaluate(async ({ BrowserWindow }) => {
      const owner = BrowserWindow.getFocusedWindow();
      if (!owner) throw new Error('No foreground window to capture');
      return (await owner.webContents.capturePage()).toPNG().toString('base64');
    });
    await writeFile(info.outputPath(theme + '-prediction.png'), Buffer.from(image, 'base64'));
    await editor.focus();
    await page.keyboard.press('Escape');
    await expect(editor.locator('.composer-prediction')).toHaveCount(0);
    await page.keyboard.press('Shift+Tab');
    await expect(editor).not.toBeFocused();
  });
}

test('a late prediction from another workspace cannot enter the selected conversation', async ({
  app,
  page,
  mock,
  workspaces,
}) => {
  const b = await openSession(
    app,
    page,
    workspaces,
    'other workspace',
    'session-title',
    'Reference session.',
  );
  await idle(page);
  await prefer(page, { key: 'promptPredictions', value: true });
  const delayed = scenario + '-delayed';
  await openSession(app, page, workspaces, 'prediction owner', delayed, question);
  await expect.poll(async () => (await requests(mock, delayed)).length).toBe(2);
  await row(page, b.id).click();
  await expect(page.getByTestId('conversation')).toHaveAttribute('data-session-id', b.id);
  await page.getByTestId('composer-input').fill('Private draft in B');
  await new Promise((resolve) => setTimeout(resolve, 2400));
  await expect(page.getByTestId('composer-input')).toHaveText('Private draft in B');
  await expect(page.locator('.composer-prediction')).toHaveCount(0);
});

test('closing Electron does not wait for a stalled prediction', async ({
  app,
  page,
  mock,
  workspaces,
}) => {
  await prefer(page, { key: 'promptPredictions', value: true });
  const stalled = scenario + '-timeout';
  await openSession(app, page, workspaces, 'shutdown', stalled, question);
  await expect.poll(async () => (await requests(mock, stalled)).length).toBe(2);
  const closed = app.waitForEvent('close', { timeout: 6000 });
  await app.close();
  await closed;
});

test('statistics hover stays inside the rounded outline, open and closed', async ({
  page,
}, info) => {
  await prefer(page, { key: 'language', value: 'en' });
  await openSettings(page);
  await expect(page.getByTestId('setting-predictions')).toBeChecked();
  const panel = page.getByTestId('prediction-stats');
  const header = panel.locator('summary');
  for (const open of [false, true]) {
    if (open) await header.click();
    await header.hover();
    const corners = await header.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const inside = (x: number, y: number) => el.contains(document.elementFromPoint(x, y));
      return [
        inside(r.left + 1, r.top + 1),
        inside(r.right - 1, r.top + 1),
        inside(r.left + 1, r.bottom - 1),
      ];
    });
    expect(corners).toEqual([false, false, open]);
  }
  await panel.screenshot({ path: info.outputPath('statistics-hover.png'), scale: 'css' });
  await header.focus();
  await header.press('Space');
  await expect(panel).not.toHaveAttribute('open', '');
  await expect(header).toBeFocused();
});
