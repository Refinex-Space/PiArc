// The real renderer, preload, native confirmation and Rust catalog, with isolated app data.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, makeWorkspace, openFolder, startSession, test } from './sessions.js';
import { idle, prefer } from './t19.js';
import { closeSettings, openSettings } from './settings-panel.js';

test('the Chinese add menu shows the environment icon and short attachment label', async ({
  page,
  app,
  workspaces,
}) => {
  const project = await makeWorkspace(workspaces, 'Menu fixture', {});
  await openFolder(page, app, project);
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await page.getByTestId('composer-add').click();
  const environments = page.getByRole('menuitem', { name: '环境与凭证', exact: true });
  await expect(environments.locator(':scope > svg')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '附件', exact: true })).toBeVisible();
  await environments.click();
  await expect(page.getByTestId('settings-page-environments')).toBeVisible();
});

test('environment metadata survives navigation and deleting it needs native consent', async ({
  page,
  app,
  workspaces,
}) => {
  const project = await makeWorkspace(workspaces, 'Environment catalog', {});
  await openFolder(page, app, project);
  await prefer(page, { key: 'language', value: 'en' });
  await prefer(page, { key: 'appearance.theme', value: 'light' });
  await openSettings(page);
  await page.getByTestId('settings-nav-environments').click();
  const pane = page.getByTestId('environments-settings');
  await expect(pane.getByText('This project has no environments yet.')).toBeVisible();
  await pane.getByRole('button', { name: 'New environment' }).click();
  const typePicker = pane.getByRole('combobox', { name: 'Environment type' });
  await expect(typePicker).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(pane.getByLabel('Enabled', { exact: true })).toHaveCSS('appearance', 'none');
  const gap = await pane.locator('.environment-actions').evaluate((footer) => {
    const preceding = footer
      .closest('form')
      ?.querySelector('.environment-fields .settings-row:last-child');
    const first = footer.querySelector('button');
    if (!first || !preceding) throw new Error('Environment form actions missing');
    return first.getBoundingClientRect().top - preceding.getBoundingClientRect().bottom;
  });
  expect(gap).toBeGreaterThan(0);
  await typePicker.selectOption('production');
  await expect(pane.getByLabel('Default for new sessions')).toBeDisabled();
  await typePicker.selectOption('development');
  await pane.getByLabel('Name', { exact: true }).fill('Local integration');
  const description = pane.getByLabel('Description', { exact: true });
  const note =
    '用于验证订单同步、退款和每日核对。\nThis environment uses synthetic integration fixtures only.';
  const sizes = await Promise.all(
    [
      pane.getByLabel('Name', { exact: true }),
      typePicker,
      pane.getByLabel('Sort order', { exact: true }),
    ].map(async (control) => {
      const rect = await control.boundingBox();
      if (!rect) throw new Error('Missing editor control');
      return rect;
    }),
  );
  const first = sizes[0];
  if (!first) throw new Error('Missing name field');
  for (const rect of sizes) {
    expect(rect.width).toBeCloseTo(first.width, 0);
    expect(rect.x).toBeCloseTo(first.x, 0);
  }
  await expect(description).toHaveJSProperty('tagName', 'TEXTAREA');
  await expect(description).toHaveCSS('resize', 'vertical');
  const descriptionBox = await description.boundingBox();
  expect(descriptionBox?.width).toBeGreaterThan(first.width * 2);
  await description.fill(note);
  await pane.getByLabel('Default for new sessions').check();
  await pane.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(pane.getByText('Local integration', { exact: true })).toBeVisible();
  await pane.getByRole('button', { name: 'Resources', exact: true }).click();
  await pane.getByRole('button', { name: 'Add MySQL resource' }).click();
  const editor = pane.locator('form');
  await editor.getByLabel('Resource name').fill('Synthetic billing');
  await editor.getByLabel('Stable alias').fill('billing');
  await editor.getByLabel('Host', { exact: true }).fill('localhost');
  await editor.getByLabel('Database', { exact: true }).fill('fixture');
  await editor.getByLabel('Username').fill('fixture_user');
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(editor.getByLabel('Stable alias')).toHaveValue('billing');
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(pane.getByText('Synthetic billing', { exact: true })).toBeVisible();
  await expect(pane.getByRole('button', { name: 'Test connection' })).toBeDisabled();
  await expect(pane.locator('input[type=password]')).toHaveCount(0);
  await pane.getByRole('button', { name: 'Edit resource', exact: true }).click();
  await expect(editor.locator('.environment-actions button')).toHaveText(['Cancel', 'Save']);
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  const removeResource = pane.getByRole('button', {
    name: 'Delete resource Synthetic billing',
    exact: true,
  });
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await removeResource.click();
  await expect(pane.getByText('Synthetic billing', { exact: true })).toBeVisible();
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await removeResource.click();
  await expect(pane.getByText('No resources in this environment.')).toBeVisible();
  await pane.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByTestId('settings-nav-git').click();
  await page.getByTestId('settings-nav-environments').click();
  await expect(pane.getByText('Local integration', { exact: true })).toBeVisible();
  const evidence = path.join(import.meta.dirname, '../../../tmp/evidence/environments');
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, 'catalog-en.png') });
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await prefer(page, { key: 'appearance.theme', value: 'dark' });
  await expect(pane.getByRole('button', { name: '编辑环境' })).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'catalog-zh-dark.png') });
  await pane.getByRole('button', { name: '编辑环境' }).click();
  await prefer(page, { key: 'appearance.theme', value: 'light' });
  await expect(pane.getByRole('combobox', { name: '环境类型' })).toBeVisible();
  await page
    .getByTestId('settings-page-environments')
    .screenshot({ path: path.join(evidence, 'environment-form-zh-light.png') });
  await pane.getByRole('button', { name: '取消', exact: true }).click();
  await prefer(page, { key: 'language', value: 'en' });
  await pane.getByRole('button', { name: 'Edit environment' }).click();
  const editActions = page
    .getByRole('dialog', { name: 'Edit environment' })
    .locator('.environment-actions')
    .getByRole('button');
  await expect(editActions).toHaveText(['Cancel', 'Save']);
  await pane.getByRole('button', { name: 'Cancel', exact: true }).click();
  const remove = pane.getByRole('button', {
    name: 'Delete environment Local integration',
    exact: true,
  });
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await remove.click();
  await expect(pane.getByText('Local integration', { exact: true })).toBeVisible();
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await remove.click();
  await expect(pane.getByText('This project has no environments yet.')).toBeVisible();
});

test('the workspace picker has one visible chevron and a single keyboard focus ring', async ({
  page,
  app,
  workspaces,
}) => {
  const project = await makeWorkspace(workspaces, 'Workspace picker', {});
  await openFolder(page, app, project);
  await prefer(page, { key: 'language', value: 'en' });
  await openSettings(page);
  const nav = page.getByTestId('settings-nav-environments');
  await nav.click();
  const select = page.locator('.settings-scope-project > select');
  await expect(select).toBeVisible();
  await expect(select).toHaveCSS('appearance', 'none');
  await expect(select).toHaveCSS('border-top-width', '0px');
  const pill = page.locator('.settings-scope-project');
  const width = await pill.boundingBox();
  expect(width).not.toBeNull();
  expect((await select.boundingBox())?.width).toBeCloseTo(width?.width ?? 0, 0);
  await select.click();
  await page.keyboard.press('Escape');
  await expect(pill).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(select).toBeFocused();
  await expect(select).toHaveCSS('outline-style', 'none');
  await expect(pill).toHaveCSS('outline-style', 'solid');
});

test('environment maintenance opens at the current scroll position in a long catalog', async ({
  page,
  app,
  workspaces,
}) => {
  const workspace = await makeWorkspace(workspaces, 'Long catalog', {});
  await openFolder(page, app, workspace);
  await prefer(page, { key: 'language', value: 'en' });
  await openSettings(page);
  await page.getByTestId('settings-nav-environments').click();
  const pane = page.getByTestId('environments-settings');
  const add = pane.getByRole('button', { name: 'New environment', exact: true });
  for (let index = 1; index <= 14; index++) {
    const name = 'Integration ' + String(index).padStart(2, '0');
    await add.click();
    await pane.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
    await pane.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(pane.getByText(name, { exact: true })).toBeVisible();
  }
  const open = pane
    .locator('.settings-item')
    .filter({ hasText: 'Integration 12' })
    .getByRole('button', { name: 'Edit environment' });
  await open.scrollIntoViewIfNeeded();
  const scroll = page.locator('.settings-page');
  const before = await scroll.evaluate((el) => el.scrollTop);
  await open.click();
  const modal = page.getByRole('dialog', { name: 'Edit environment', exact: true });
  await expect(modal).toBeVisible();
  expect(before).toBeGreaterThan(0);
  await expect(modal.getByRole('button', { name: 'Save', exact: true })).toBeInViewport();
  await expect(modal.getByRole('textbox', { name: 'Name', exact: true })).toBeFocused();
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(before);
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(before);
  await add.click();
  const fresh = page.getByRole('dialog', { name: 'New environment', exact: true });
  await expect(fresh.getByRole('textbox', { name: 'Name', exact: true })).toBeFocused();
  await fresh.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(add).toBeFocused();
});

test('the composer add menu selects a session environment and @ references only that environment', async ({
  page,
  app,
  workspaces,
}) => {
  const dir = await makeWorkspace(workspaces, 'Composer environments', {
    'orders.txt': 'synthetic fixture',
  });
  await openFolder(page, app, dir);
  await prefer(page, { key: 'language', value: 'en' });
  const session = await startSession(page, 'Start', 't18-chat');
  await idle(page);
  await openSettings(page);
  await page.getByTestId('settings-nav-environments').click();
  const w = await page.locator('.settings-scope-project > select').inputValue();
  // Use normal Core/IPC mutations for the catalog. Only the native password typing is
  // substituted, by a main-process-only testing export with a fixed synthetic value.
  const target = await page.evaluate(async (workspace) => {
    const snap = parse(await window.piarc.environmentCatalog(workspace));
    function parse(text: string) {
      return JSON.parse(text) as {
        fingerprint: string;
        catalog: {
          owner: { id: string; revision: number } | null;
          environments: { id: string; revision: number; name: string }[];
        };
      };
    }
    await window.piarc.editEnvironment(workspace, {
      owner: snap.catalog.owner,
      fingerprint: snap.fingerprint,
      edit: {
        op: 'create',
        fields: {
          name: 'Integration lab',
          kind: 'development',
          description: '',
          enabled: true,
          isDefault: false,
          position: 0,
        },
      },
    });
    const current = parse(await window.piarc.environmentCatalog(workspace));
    const env = current.catalog.environments[0];
    if (!env || !current.catalog.owner) throw new Error('Fixture environment not created');
    return {
      workspace,
      environment: env.id,
      environmentRevision: env.revision,
      owner: current.catalog.owner,
      fingerprint: current.fingerprint,
    };
  }, w);
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  const resource = await page.evaluate(async (target) => {
    const fields = {
      name: 'Order data',
      alias: 'orders',
      description: 'Orders for local tests',
      enabled: true,
      agentAccess: false,
    };
    const config = {
      host: 'localhost',
      port: 3306,
      database: 'fixture',
      user: 'fixture_user',
      developmentPlaintext: false,
    };
    await window.piarc.editEnvironmentResource(target, { op: 'create', fields, config });
    const rows = JSON.parse(await window.piarc.environmentResources(target)) as {
      id: string;
      revision: number;
    }[];
    if (!rows[0]) throw new Error('Fixture resource not created');
    return { id: rows[0].id, fields, config };
  }, target);
  await app.evaluate(
    async (_e, args) => {
      await globalThis.__piarcTestHooks?.core.fixtureEnvironmentPassword(
        JSON.stringify(args.target),
        args.id,
        1,
      );
    },
    { target, id: resource.id },
  );
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await page.evaluate(
    async ({ target, resource }) => {
      await window.piarc.editEnvironmentResource(target, {
        op: 'update',
        id: resource.id,
        revision: 2,
        fields: { ...resource.fields, agentAccess: true },
        config: resource.config,
      });
    },
    { target, resource },
  );
  await closeSettings(page);
  await page.getByTestId('composer-add').click();
  await expect(page.getByRole('group', { name: 'Session environment' })).toBeVisible();
  const evidence = path.join(import.meta.dirname, '../../../tmp/evidence/environments');
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, 'composer-plus.png') });
  await page.getByRole('menuitemradio', { name: /Integration lab/u }).click();
  await expect(page.getByTestId('session-environment')).toContainText('Integration lab');
  const input = page.getByTestId('composer-input');
  await input.click();
  await page.keyboard.type('@orders');
  const option = page
    .getByTestId('mention-popup')
    .getByRole('option')
    .filter({ hasText: 'Environment resource' });
  await expect(option).toContainText('orders');
  await page.screenshot({ path: path.join(evidence, 'composer-resource-mention.png') });
  await option.click();
  await expect(input.locator('[data-resource-mention]')).toHaveCount(1);
  await page.getByTestId('composer-add').click();
  await expect(page.getByRole('group', { name: 'Session environment' })).toBeVisible();
  await page.getByRole('menuitemradio', { name: 'No environment', exact: true }).click();
  await input.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('composer-problems')).toContainText('no longer available');
  const selected = await page.evaluate(
    async ({ w, session }) =>
      JSON.parse(await window.piarc.environmentChoices(w, session)) as {
        selected: string | null;
        resources: unknown[];
      },
    { w, session },
  );
  expect(selected.selected).toBeNull();
  expect(selected.resources).toEqual([]);
});
