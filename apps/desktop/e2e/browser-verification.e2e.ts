import { chooseTool } from './session-tools.js';
import { writeFile } from 'node:fs/promises';
// Real browser guests exercise storage, focus, durable page assertions and manual return.
import type { ElectronApplication, Page } from '@playwright/test';
import { acceptImages, clickInPage, observe, openPage, serve } from './browser-b3.js';
import { expect, test, startSession, relaunch, row } from './sessions.js';
import { idle, openSession, requests, userTexts } from './t19.js';

async function script(app: ElectronApplication, id: string, source: string) {
  const result = await app.evaluate(
    async (_e, args) => globalThis.__piarcTestHooks?.browserScript(args.id, args.source, 30000),
    { id, source },
  );
  if (!result || result.error) throw new Error(result?.error?.message ?? 'No browser result');
  return result.output.trim();
}
const files = {
  '/a': {
    type: 'text/html',
    body: '<!doctype html><title>Alpha</title><h1>Alpha</h1><button id="save">Save A</button>',
  },
  '/b': {
    type: 'text/html',
    body: '<!doctype html><title>Beta</title><h1>Beta</h1><button id="save">Save B</button>',
  },
  '/order': {
    type: 'text/html',
    body: '<!doctype html><title>Order</title><button id="confirm" onclick="this.textContent=\'Checked\'">Confirm</button>',
  },
};
test('two sessions retain their own cart and foreground while verifying the same origin', async ({
  app,
  page,
  workspaces,
}) => {
  const s = await serve(files);
  try {
    const { id: a } = await openSession(
      app,
      page,
      workspaces,
      'Independent carts',
      't18-chat#carta',
      'Hello',
    );
    await idle(page);
    await openPage(page, s.origin + '/a', 'Alpha');
    await page.getByTestId('new-session').click();
    const b = await startSession(page, 'Second buyer', 't18-chat#cartb', 'none');
    await idle(page);
    await openPage(page, s.origin + '/b', 'Beta');
    const ids = [a, b];
    const initial = await Promise.all(ids.map((id) => observe(app, id)));
    const start = 'const task=await taskSpace(); const p=task.page("p1");';
    await Promise.all(
      ids.map((id) =>
        script(app, id, start + 'await p.goto(' + JSON.stringify(s.origin + '/order') + ');'),
      ),
    );
    await script(app, a, start + 'await p.evaluate(()=>localStorage.setItem("cart","Blue"));');
    const get = start + 'console.log(await p.evaluate(()=>localStorage.getItem("cart")??"empty"));';
    expect(await script(app, a, get)).toBe('Blue');
    expect(await script(app, b, get)).toBe('empty');
    expect((await Promise.all(ids.map((id) => observe(app, id)))).map((x) => x.active)).toEqual(
      initial.map((x) => x.active),
    );
    await Promise.all(ids.map((id) => script(app, id, start + 'await task.finish({keep:[]});')));
  } finally {
    await s.close();
  }
});
test('a background manual request shows its reason and resumes at the confirmed page', async ({
  app,
  page,
  workspaces,
  mock,
}, info) => {
  const s = await serve(files);
  try {
    const { id } = await openSession(
      app,
      page,
      workspaces,
      'Order review',
      't18-chat',
      'Review order',
    );
    await idle(page);
    await openPage(page, s.origin + '/a', 'Alpha');
    const active = (await observe(app, id)).active;
    const source = 'const task=await taskSpace("order review");const p=task.page("p1");';
    await script(
      app,
      id,
      source +
        'await p.goto(' +
        JSON.stringify(s.origin + '/order') +
        ');await task.handOff("Review the order total");',
    );
    expect((await observe(app, id)).active).toBe(active);
    const step = row(page, id).getByTestId('browser-human-step');
    await expect(step).toHaveAccessibleName(/Review the order total/);
    await step.click();
    await expect(page.getByTestId('browser-agent-bar')).toContainText('Review the order total');
    await page
      .getByTestId('browser-agent-bar')
      .screenshot({ path: info.outputPath('manual-step.png') });
    await clickInPage(app, s.origin + '/order', '#confirm');
    await page.getByTestId('browser-hand-back').click();
    await expect(step).toHaveCount(0);
    await expect
      .poll(async () => userTexts((await requests(mock, 't18-chat')).at(-1)?.body ?? {}).join(' '))
      .toContain('handed back');
    expect(
      await script(
        app,
        id,
        source +
          'console.log(await p.verifyText("#confirm","Checked"));await task.finish({keep:[]});',
      ),
    ).toContain('"passed":true');
  } finally {
    await s.close();
  }
});
test('three live picks across pages keep their addresses alongside one visual note', async ({
  app,
  page,
  workspaces,
  userDataDir,
  mock,
}, info) => {
  await acceptImages(userDataDir);
  const s = await serve(files);
  try {
    await openSession(app, page, workspaces, 'Design comparison', 't19-chat', 'Hello');
    await idle(page);
    await openPage(page, s.origin + '/a', 'Alpha');
    await page.getByTestId('browser-pick-toggle').click();
    const firstSelection = performance.now();
    await clickInPage(app, s.origin + '/a', '#save');
    await expect(page.getByTestId('browser-pick-count')).toHaveText('1');
    await clickInPage(app, s.origin + '/a', 'h1');
    await expect(page.getByTestId('browser-pick-count')).toHaveText('2');
    await openPage(page, s.origin + '/b', 'Beta');
    await page.getByTestId('browser-pick-toggle').click();
    await clickInPage(app, s.origin + '/b', '#save');
    await expect(page.getByTestId('browser-pick-count')).toHaveText('3');
    await page.screenshot({ path: info.outputPath('live-picks.png') });
    await page.getByTestId('browser-annotate-toggle').click();
    await page.getByTestId('browser-annotate-tool-marker').click();
    await page.getByTestId('browser-annotate-canvas').click({ position: { x: 60, y: 60 } });
    await page.getByTestId('browser-annotate-comment').fill('Check the gap');
    await page
      .getByTestId('browser-annotate-card')
      .getByRole('button', { name: 'Add to conversation (4)', exact: true })
      .click();
    await expect(page.getByTestId('pending-browser-context')).toHaveCount(2);
    await expect(page.getByTestId('pending-attachment')).toHaveCount(4);
    await expect(page.getByTestId('composer-input')).toBeFocused();
    await page.keyboard.press('Enter');
    const payload = async () =>
      userTexts((await requests(mock, 't19-chat')).at(-1)?.body ?? {}).join('\n');
    await expect.poll(payload).toContain('Check the gap');
    await writeFile(
      info.outputPath('selection-timing.json'),
      JSON.stringify({
        selectedElements: 3,
        regions: 1,
        detailDialogs: 0,
        firstPickToReceiptMs: Math.round(performance.now() - firstSelection),
      }),
    );
    const text = await payload();
    for (const word of [
      s.origin + '/a',
      s.origin + '/b',
      'Save A',
      'Save B',
      'captured at',
      'navigation',
    ])
      expect(text).toContain(word);
  } finally {
    await s.close();
  }
});
test('a verification left open at restart requires an explicit fresh review', async ({
  app,
  page,
  workspaces,
  userDataDir,
  appForm,
}) => {
  const { id } = await openSession(app, page, workspaces, 'Recovery', 't18-chat', 'Hello');
  await idle(page);
  await script(app, id, 'const s=await taskSpace("Obsolete");await s.handOff("Cancelled review");');
  await row(page, id).getByTestId('browser-human-step').click();
  await page.getByRole('button', { name: 'Cancel request' }).click();
  await expect(row(page, id).getByTestId('browser-human-step')).toHaveCount(0);
  await script(
    app,
    id,
    'const s=await taskSpace("Checkout");await s.handOff("Confirm the total");',
  );
  await app.close();
  const next = await relaunch(appForm, userDataDir);
  try {
    await row(next.page, id).getByTestId('session-title').click();
    if (!(await next.page.getByTestId('tile-preview').isVisible()))
      await chooseTool(next.page, 'preview');
    await expect(next.page.getByRole('button', { name: 'Reopen for review' })).toHaveCount(1);
    await expect(next.page.getByText(/Interrupted: Obsolete/)).toHaveCount(0);
    await next.page.getByRole('button', { name: 'Reopen for review' }).click();
    await expect(next.page.getByTestId('browser-agent-bar')).toContainText('Confirm the total');
  } finally {
    await next.app.close();
  }
});

async function expectMixedBrowserReceipt(view: Page) {
  const card = view.getByTestId('browser-card');
  const work = view.getByTestId('completed-work-toggle');
  if (
    !(await card.isVisible()) &&
    (await work.count()) === 1 &&
    (await work.getAttribute('aria-expanded')) === 'false'
  ) {
    await work.click();
  }
  const receipt = card.getByTestId('verification-receipt');
  await expect(receipt).toHaveAttribute('data-status', 'failed');
  await expect(receipt).toHaveAttribute('data-applicability', 'observationOnly');
  if ((await receipt.getAttribute('open')) === null) {
    await receipt.locator('summary').focus();
    await view.keyboard.press('Enter');
  }
  await expect(receipt).toHaveAttribute('open', '');
  await expect(receipt.locator('summary')).toContainText('1 assertion passed · 2 failed');
  return receipt;
}

test('keeps page measurements separate from a successful script exit', async ({
  app,
  page,
  workspaces,
  appForm,
  userDataDir,
}, info) => {
  const { id } = await openSession(
    app,
    page,
    workspaces,
    'Verified receipt',
    'browser-verdicts',
    'Check the result',
  );
  await idle(page);
  const card = page.getByTestId('browser-card');
  const assertions = card.getByTestId('browser-verification');
  if (!(await assertions.first().isVisible())) await card.getByRole('button').first().click();
  await expect(assertions).toHaveCount(3);
  await expect(assertions.nth(0)).toContainText('Check passed');
  await expect(assertions.nth(1)).toContainText('Check failed');
  await expect(assertions.nth(2)).toContainText('0 matches');
  const read = async (view: typeof page) => {
    const raw: unknown = JSON.parse(
      await view.evaluate((session) => window.piarc.transcriptWindow(session, null, 50), id),
    );
    if (
      typeof raw !== 'object' ||
      raw === null ||
      !('verification' in raw) ||
      !Array.isArray(raw.verification)
    ) {
      throw new Error('The transcript has no Core verification records');
    }
    return raw.verification as unknown[];
  };
  const before = await read(page);
  expect(before).toMatchObject([
    {
      kind: 'browser',
      status: 'failed',
      applicability: 'observationOnly',
      checks: [{ passed: true }, { passed: false }, { passed: false }],
    },
  ]);
  const receipt = await expectMixedBrowserReceipt(page);
  await receipt.screenshot({ path: info.outputPath('browser-observation-receipt.png') });
  await writeFile(
    info.outputPath('core-browser-verification.json'),
    JSON.stringify(before, null, 2),
  );
  await app.close();
  const next = await relaunch(appForm, userDataDir);
  try {
    await row(next.page, id).getByTestId('session-title').click();
    expect(await read(next.page)).toEqual(before);
    await expectMixedBrowserReceipt(next.page);
  } finally {
    await next.app.close();
  }
});

test('two sibling agents of the same type wait and resume their own pages', async ({
  app,
  page,
  workspaces,
  mock,
}) => {
  test.setTimeout(150000);
  const { id } = await openSession(
    app,
    page,
    workspaces,
    'Parallel review',
    'browser-workers',
    'Review both tasks',
    {
      '.claude/agents/reviewer.md':
        '---\nname: reviewer\ndescription: Verify the assigned page.\ntools: Browser\n---\nUse the browser to check your assigned page.',
    },
  );
  const pending = row(page, id).getByTestId('browser-human-step');
  await expect(pending).toHaveCount(2, { timeout: 30000 });
  for (const worker of ['billing', 'shipping']) {
    await row(page, id)
      .getByRole('button', { name: new RegExp('Check ' + worker) })
      .click();
    await expect(page.getByTestId('browser-agent-bar')).toContainText('Check ' + worker);
    await page.getByTestId('browser-hand-back').click();
    await expect
      .poll(async () =>
        JSON.stringify((await requests(mock, 'browser-worker-' + worker)).at(-1)?.body ?? {}),
      )
      .toContain('consoleErrors');
  }
  await idle(page);
  await expect(pending).toHaveCount(0);
  await expect(page.getByTestId('agent-message').getByText('Both workers returned.')).toBeVisible();
});

test('reload after a guest crash restores the selected page without replaying its previous click', async ({
  app,
  page,
  workspaces,
}) => {
  const s = await serve(files);
  try {
    const { id } = await openSession(app, page, workspaces, 'Recover page', 't18-chat', 'Hello');
    await idle(page);
    await openPage(page, s.origin + '/order', 'Order');
    await clickInPage(app, s.origin + '/order', '#confirm');
    await app.evaluate(({ webContents }, url) => {
      const tab = webContents.getAllWebContents().find((c) => c.getURL() === url);
      if (!tab) throw new Error('No order page');
      tab.forcefullyCrashRenderer();
    }, s.origin + '/order');
    await expect(page.getByTestId('browser-crashed')).toBeVisible();
    await page.getByTestId('browser-crashed').getByRole('button').click();
    await expect.poll(async () => (await observe(app, id)).tabs[0]?.visible).toBe(true);
    await expect(page.getByTestId('browser-crashed')).toHaveCount(0);
    await expect
      .poll(() =>
        app.evaluate(async ({ webContents }, url) => {
          const c = webContents.getAllWebContents().find((w) => w.getURL() === url);
          const label: unknown = await c?.executeJavaScript(
            'document.querySelector("button")?.textContent',
          );
          return typeof label === 'string' ? label : undefined;
        }, s.origin + '/order'),
      )
      .toBe('Confirm');
  } finally {
    await s.close();
  }
});
