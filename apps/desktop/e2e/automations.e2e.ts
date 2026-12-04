import { expect, test } from './sessions.js';
import { idle, openSession } from './t19.js';

test('a chat proposal, a native grant and an extra run share one persistent definition', async ({
  app,
  page,
  workspaces,
}, info) => {
  const recordVideo = process.env.PIARC_EVIDENCE_TASK === 'Automations';
  if (recordVideo) await page.screencast.start({ path: info.outputPath('scheduled-tasks.webm') });
  const { ws } = await openSession(
    app,
    page,
    workspaces,
    'automations',
    'automation-proposal',
    'Schedule a weekday code review.',
    { 'project.txt': 'Check the boundary.' },
  );
  const card = page.getByTestId('automation-card');
  await expect(card).toContainText('Weekday code review', { timeout: 30000 });
  await idle(page);
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          JSON.parse(await window.piarc.automationRequest('{"action":"list"}')) as unknown,
      ),
    )
    .toEqual([]);
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await card.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(card).toContainText('Saved');
  await page.screenshot({ path: info.outputPath('chat-card.png') });
  await page.getByTestId('automations-nav').click();
  const area = page.getByTestId('automations-page');
  await expect(area).toContainText('Weekday code review');
  await area.getByRole('button', { name: /Weekday code review/ }).click();
  const detail = page.getByTestId('automation-detail');
  await detail.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(detail.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await detail.getByRole('button', { name: 'Run now' }).click();
  await detail.getByRole('button', { name: 'Close', exact: true }).click();
  await area.getByRole('radio', { name: 'Run history' }).check();
  await expect(area).toContainText('The scheduled review read project.txt.', { timeout: 45000 });
  const ledger = await page.evaluate(async (workspace) => {
    const list: unknown = JSON.parse(
      await window.piarc.automationRequest(JSON.stringify({ action: 'list', workspace })),
    );
    const runs: unknown = JSON.parse(
      await window.piarc.automationRequest(JSON.stringify({ action: 'runs', workspace })),
    );
    return { list, runs };
  }, ws);
  expect(ledger.list).toMatchObject([{ status: 'paused', starts: 1 }]);
  expect(ledger.runs).toMatchObject([
    { status: 'succeeded', trigger: 'manual', sessionId: expect.any(String) },
  ]);
  await page.screenshot({ path: info.outputPath('run-history.png') });
  if (recordVideo) await page.screencast.stop();
});

test('the shared picker closes before its automation editor, with pointer and keyboard focus', async ({
  page,
}, info) => {
  await page.evaluate(() => window.piarc.setPreference({ key: 'language', value: 'en' }));
  await page.getByTestId('automations-nav').click();
  await page
    .getByTestId('automations-page')
    .getByRole('button', { name: 'New task', exact: true })
    .first()
    .click();
  const editor = page.getByTestId('automation-editor'),
    select = editor.getByRole('combobox', { name: 'Schedule', exact: true });
  await select.click();
  const style = await select.evaluate((e) => {
    const popup = getComputedStyle(e, '::picker(select)'),
      c = getComputedStyle(e);
    return {
      open: e.matches(':open'),
      shadow: popup.boxShadow,
      edge: c.borderTopWidth,
      outline: c.outlineStyle,
      radius: popup.borderTopLeftRadius,
      reference: getComputedStyle(document.documentElement)
        .getPropertyValue('--piarc-workbench-composer-radius')
        .trim(),
    };
  });
  expect(style).toMatchObject({ open: true, shadow: 'none', edge: '0px', outline: 'none' });
  expect(style.radius).toBe(style.reference);
  await page.screenshot({ path: info.outputPath('native-picker.png') });
  await page.keyboard.press('Escape');
  await expect(editor).toBeVisible();
  await select.focus();
  await page.keyboard.press('Tab');
  await expect(editor.getByTestId('schedule-start-picker')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
});

test('scheduled tasks precede Open project and the empty view keeps a bounded reading column', async ({
  page,
}) => {
  await page.evaluate(() => window.piarc.setPreference({ key: 'language', value: 'zh-CN' }));
  const nav = page.getByTestId('automations-nav'),
    folder = page.getByTestId('open-folder');
  const positions = await Promise.all([nav.boundingBox(), folder.boundingBox()]);
  const [taskPosition, projectPosition] = positions;
  if (!taskPosition || !projectPosition) throw new Error('Missing sidebar control');
  expect(taskPosition.y).toBeLessThan(projectPosition.y);
  await expect(nav).toHaveText('定时任务');
  await nav.click();
  const area = page.getByTestId('automations-page');
  await expect(page.locator('.workbench-header h1')).toHaveCount(0);
  await expect(area.getByRole('heading', { name: '还没有定时任务' })).toBeVisible();
  await expect(area.getByRole('button', { name: '新建任务', exact: true })).toHaveCount(1);
  const grid = await area.evaluate((el) => {
    const rect = el.getBoundingClientRect(),
      content = el.querySelector('.automation-content')?.getBoundingClientRect(),
      first = el.querySelector('.automation-heading')?.getBoundingClientRect();
    if (!content || !first) throw new Error('Missing list layout');
    return { width: content.width, left: first.left - rect.left, right: rect.right - first.right };
  });
  expect(grid.left).toBeGreaterThanOrEqual(16);
  expect(grid.right).toBeGreaterThanOrEqual(16);
  expect(grid.width).toBeLessThanOrEqual(960);
  await area.getByRole('button', { name: '新建任务' }).click();
  const dlg = page.getByRole('dialog');
  const box = await dlg.boundingBox();
  if (!box) throw new Error('Missing editor bounds');
  const center = await page.evaluate(() => innerWidth / 2);
  expect(Math.abs(box.x + box.width / 2 - center)).toBeLessThan(2);
});

test('execution labels stay centered and the calendar owns date selection and Escape', async ({
  page,
}, info) => {
  await page.getByTestId('automations-nav').click();
  await page.getByTestId('automations-page').locator('header button').last().click();
  const editor = page.getByTestId('automation-editor'),
    seg = editor.getByRole('radiogroup').first();
  const offset = await seg
    .locator('label')
    .first()
    .evaluate((e) => {
      const text = Array.from(e.childNodes).find((n) => n.nodeType === Node.TEXT_NODE);
      if (!text) throw Error('missing segment text');
      const r = document.createRange();
      r.selectNodeContents(text);
      const a = e.getBoundingClientRect(),
        b = r.getBoundingClientRect();
      return {
        offset: Math.abs(b.top + b.height / 2 - a.top - a.height / 2),
        layout: getComputedStyle(e).display,
        align: getComputedStyle(e).alignItems,
      };
    });
  expect(offset.layout).toBe(
    await page
      .locator('.automation-heading .segment')
      .first()
      .evaluate((e) => getComputedStyle(e).display),
  );
  expect(offset.align).toBe('center');
  expect(offset.offset).toBeLessThan(2);
  const trigger = editor.getByTestId('schedule-start-picker');
  await trigger.click();
  const calendar = page.getByTestId('schedule-calendar');
  await expect(calendar.getByRole('grid')).toBeVisible();
  await calendar.getByTestId('calendar-next-month').click();
  await calendar.locator('button.rdp-day_button').filter({ hasText: /^15$/ }).first().click();
  await calendar.getByTestId('calendar-time').fill('20:30');
  await calendar.getByTestId('calendar-apply').click();
  await expect(trigger).toContainText('20:30');
  await trigger.click();
  await page.screenshot({ path: info.outputPath('calendar.png') });
  await page.keyboard.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(editor).toBeVisible();
  await expect(trigger).toBeFocused();
});

test('the time zone list uses the workbench thumb-only scrollbar', async ({ page }, info) => {
  await page.getByTestId('automations-nav').click();
  await page.getByTestId('automations-page').locator('header button').last().click();
  const editor = page.getByTestId('automation-editor');
  const zone = editor
    .locator('select')
    .filter({
      has: page.locator('option[value="Asia/Shanghai"],option', { hasText: /^Asia\/Shanghai$/ }),
    })
    .first();
  await zone.click();
  const gutter = await zone.evaluate((select) => {
    const popup = getComputedStyle(select, '::picker(select)');
    const first = select.querySelector('option');
    const body = select.closest('.automation-fields');
    if (!first || !body || !select.matches(':open'))
      throw Error('Expected the open time zone list');
    const edges = [
      popup.paddingLeft,
      popup.paddingRight,
      popup.borderLeftWidth,
      popup.borderRightWidth,
    ].reduce((sum, value) => sum + parseFloat(value), 0);
    return {
      popup: parseFloat(popup.width) - first.getBoundingClientRect().width - edges,
      standard: parseFloat(getComputedStyle(body, '::-webkit-scrollbar').width),
    };
  });
  expect(gutter.popup).toBeCloseTo(gutter.standard, 0);
  for (const surface of [editor.locator('.automation-fields'), editor.locator('textarea')]) {
    const track = await surface.evaluate((e) => {
      const s = getComputedStyle(e, '::-webkit-scrollbar-track');
      return [s.backgroundColor, s.borderLeftWidth];
    });
    expect(track).toEqual(['rgba(0, 0, 0, 0)', '0px']);
  }
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(zone).toHaveValue(
    await zone
      .locator('option')
      .last()
      .evaluate((e) => (e as HTMLOptionElement).value),
  );
  await zone.click();
  await zone.locator('option:checked').hover();
  await page.screenshot({ path: info.outputPath('time-zone-scrollbar.png') });
  await page.keyboard.press('Escape');
  await expect(editor).toBeVisible();
});
