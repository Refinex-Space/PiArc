// The real renderer, preload, native confirmation and Rust catalog, with isolated app data.
import { parseCatalog } from '../src/shared/environments.js';
import { resourceRows } from '../src/shared/environment-resources.js';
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
  const group = pane.getByRole('tab', { name: 'Local integration', exact: true });
  await expect(group).toHaveAttribute('aria-selected', 'true');
  await expect(
    pane
      .getByRole('region', { name: 'Resources in Local integration' })
      .getByText('No resources in this environment.'),
  ).toBeVisible();
  await expect(pane.getByRole('dialog')).toHaveCount(0);
  await pane.getByRole('button', { name: 'Add resource' }).click();
  const editor = pane.locator('form');
  const security = editor.locator('summary').filter({ hasText: 'Connection security' });
  const ca = editor.getByLabel('CA certificate (PEM)', { exact: true });
  await expect(security).toBeVisible();
  await expect(ca).toBeHidden();
  await security.press('Enter');
  await expect(ca).toBeVisible();
  const file = editor.locator('input[type=file]');
  await file.setInputFiles({
    name: 'invalid.pem',
    mimeType: 'text/plain',
    buffer: Buffer.from('invalid'),
  });
  await expect(editor.getByRole('alert')).toContainText('Could not import');
  await file.setInputFiles(
    path.join(import.meta.dirname, '../../../crates/piarc-testkit/fixtures/tls/ca.test.crt'),
  );
  await expect(ca).toHaveValue(/-----BEGIN CERTIFICATE-----/);
  await expect(editor.getByRole('alert')).toHaveCount(0);
  await security.press('Enter');
  await expect(ca).toBeHidden();
  await editor.getByLabel('Resource name').fill('Synthetic billing');
  await editor.getByLabel('Stable alias').fill('billing');
  await editor.getByLabel('Host', { exact: true }).fill('localhost');
  await editor.getByLabel('Database', { exact: true }).fill('fixture');
  await editor.getByLabel('Username').fill('fixture_user');
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await editor.getByRole('button', { name: 'Review and save', exact: true }).click();
  await expect(editor.getByLabel('Stable alias')).toHaveValue('billing');
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await editor.getByRole('button', { name: 'Review and save', exact: true }).click();
  await expect(pane.getByText('Synthetic billing', { exact: true })).toBeVisible();
  const more = pane.getByRole('button', { name: 'More actions for Synthetic billing' });
  await more.click();
  await expect(pane.getByRole('menuitem', { name: /Test connection/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.keyboard.press('Escape');
  await expect(pane.locator('input[type=password]')).toHaveCount(0);
  await expect(pane.getByRole('searchbox')).toHaveCount(0);
  const firstRow = pane
    .locator('article')
    .filter({ has: page.getByText('Synthetic billing', { exact: true }) });
  await expect(firstRow.getByText('Password required', { exact: true }).first()).toBeVisible();
  await expect(
    firstRow.getByRole('button', { name: 'Agent access for Synthetic billing: Not shared' }),
  ).toBeVisible();
  const name = firstRow.locator('.resource-name');
  await expect(name).toHaveAttribute('aria-expanded', 'true');
  await name.press('Enter');
  await expect(firstRow.getByRole('button', { name: 'Edit connection' })).toBeHidden();
  await name.press('Enter');
  await firstRow.getByRole('button', { name: 'Edit connection' }).click();
  await expect(ca).toBeVisible();
  await expect(ca).toHaveValue(/-----BEGIN CERTIFICATE-----/);
  await expect(editor.locator('.environment-actions button')).toHaveText([
    'Cancel',
    'Review and save',
  ]);
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  const removeResource = pane.getByRole('menuitem', {
    name: 'Delete resource Synthetic billing',
    exact: true,
  });
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await more.click();
  await removeResource.click();
  await expect(pane.getByText('Synthetic billing', { exact: true })).toBeVisible();
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await more.click();
  await removeResource.click();
  await expect(pane.getByText('No resources in this environment.')).toBeVisible();
  await group.click();
  await expect(group).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('settings-nav-git').click();
  await page.getByTestId('settings-nav-environments').click();
  await expect(group).toBeVisible();
  const evidence = path.join(import.meta.dirname, '../../../tmp/evidence/environments');
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: path.join(evidence, 'catalog-en.png') });
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await prefer(page, { key: 'appearance.theme', value: 'dark' });
  const zhMenu = pane.getByRole('button', { name: '环境设置：Local integration' });
  await expect(zhMenu).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'catalog-zh-dark.png') });
  await zhMenu.click();
  await pane.getByRole('menuitem', { name: '编辑环境' }).click();
  await prefer(page, { key: 'appearance.theme', value: 'light' });
  await expect(pane.getByRole('combobox', { name: '环境类型' })).toBeVisible();
  await page
    .getByTestId('settings-page-environments')
    .screenshot({ path: path.join(evidence, 'environment-form-zh-light.png') });
  await pane.getByRole('button', { name: '取消', exact: true }).click();
  await prefer(page, { key: 'language', value: 'en' });
  const envMenu = pane.getByRole('button', { name: 'Environment settings for Local integration' });
  await envMenu.click();
  await pane.getByRole('menuitem', { name: 'Edit environment' }).click();
  const editActions = page
    .getByRole('dialog', { name: 'Edit environment' })
    .locator('.environment-actions')
    .getByRole('button');
  await expect(editActions).toHaveText(['Cancel', 'Save']);
  await pane.getByRole('button', { name: 'Cancel', exact: true }).click();
  const remove = pane.getByRole('menuitem', {
    name: 'Delete environment Local integration',
    exact: true,
  });
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await envMenu.click();
  await remove.click();
  await expect(group).toBeVisible();
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await envMenu.click();
  await remove.click();
  await expect(pane.getByText('This project has no environments yet.')).toBeVisible();
});

test('every resource kind survives the native save confirmation and reopens with its own scope', async ({
  page,
  app,
  workspaces,
}) => {
  const workspace = await makeWorkspace(workspaces, 'Resource types', {});
  await openFolder(page, app, workspace);
  await prefer(page, { key: 'language', value: 'en' });
  await openSettings(page);
  await page.getByTestId('settings-nav-environments').click();
  const pane = page.getByTestId('environments-settings');
  await pane.getByRole('button', { name: 'New environment' }).click();
  await pane.getByLabel('Name', { exact: true }).fill('Development');
  await pane.getByRole('button', { name: 'Save', exact: true }).click();
  await pane.getByRole('tab', { name: 'Development', exact: true }).click();
  const projectPath = await page.locator('.settings-scope-project > select').inputValue();
  const snapshot = parseCatalog(
    await page.evaluate((w) => window.piarc.environmentCatalog(w), projectPath),
  );
  if (
    snapshot.catalog.status !== 'ready' ||
    !snapshot.catalog.owner ||
    !snapshot.catalog.environments[0]
  )
    throw new Error('Fixture environment unavailable');
  const environment = snapshot.catalog.environments[0];
  const scopeTarget = {
    workspace: projectPath,
    owner: snapshot.catalog.owner,
    fingerprint: snapshot.fingerprint,
    environment: environment.id,
    environmentRevision: environment.revision,
  };
  for (const kind of ['mysql', 'oracle', 'redis', 'elasticsearch', 'http', 'nacos', 'custom']) {
    await pane.getByRole('button', { name: 'Add resource', exact: true }).click();
    const form = pane.locator('form');
    await form.getByLabel('Resource type').selectOption(kind);
    if (kind === 'custom') {
      const rects = await Promise.all(
        ['Resource type', 'Resource name', 'Stable alias', 'Purpose'].map(async (label) => {
          const rect = await form.getByLabel(label, { exact: true }).boundingBox();
          if (!rect) throw new Error('Custom resource field is missing: ' + label);
          return rect;
        }),
      );
      const first = rects[0];
      if (!first) throw new Error('Missing custom resource selector');
      for (const rect of rects.slice(1)) {
        expect(rect.x).toBeCloseTo(first.x, 0);
        expect(rect.width).toBeCloseTo(first.width, 0);
        expect(rect.y).toBeGreaterThan(first.y);
      }
    }
    await form.getByLabel('Resource name').fill(kind);
    await form.getByLabel('Stable alias').fill(kind);
    if (kind !== 'custom') {
      await form.getByLabel('Host', { exact: true }).fill('127.0.0.1');
      if (kind === 'mysql' || kind === 'oracle')
        await form
          .getByLabel(kind === 'mysql' ? 'Database' : 'Service name', { exact: true })
          .fill('fixture');
      if (!['http', 'elasticsearch'].includes(kind))
        await form.getByLabel('Username', { exact: true }).fill('fixture');
    } else await expect(form.getByLabel('Host', { exact: true })).toHaveCount(0);
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
    await form.getByRole('button', { name: 'Review and save', exact: true }).click();
    const row = pane.locator('article').filter({ has: page.getByText(kind, { exact: true }) });
    await expect(row.locator('.resource-name')).toHaveAttribute('aria-expanded', 'true');
    if (!['http', 'custom'].includes(kind)) {
      const image = row.locator('.resource-mark img');
      await expect(image).toHaveAttribute('src', './resource-marks/' + kind + '.svg');
      await expect
        .poll(() => image.evaluate((el) => el instanceof HTMLImageElement && el.naturalWidth > 0))
        .toBe(true);
    } else await expect(row.locator('.resource-mark svg')).toBeVisible();
    await row
      .getByRole('button', {
        name: kind === 'custom' ? 'Edit resource' : 'Edit connection',
        exact: true,
      })
      .click();
    await expect(form.getByLabel('Resource type')).toHaveValue(kind);
    await expect(form.getByLabel('Resource type')).toBeDisabled();
    await form.getByRole('button', { name: 'Cancel', exact: true }).click();
    if (kind === 'http') {
      await expect(row.getByRole('button', { name: 'Set token', exact: true })).toBeVisible();
      await row.getByRole('button', { name: 'Operation history', exact: true }).click();
      await expect(row.getByText('No operations recorded yet.')).toBeVisible();
      await row.getByRole('button', { name: 'Connection info' }).click();
    }
    if (['redis', 'http', 'elasticsearch', 'nacos'].includes(kind)) {
      const current = resourceRows(
        await page.evaluate((t) => window.piarc.environmentResources(t), scopeTarget),
      ).find((r) => r.kind === kind);
      if (!current) throw new Error('Fixture resource unavailable');
      await app.evaluate(
        async (_e, { target, id, revision }) => {
          await globalThis.__piarcTestHooks?.core.fixtureEnvironmentPassword(
            JSON.stringify(target),
            id,
            revision,
          );
        },
        { target: scopeTarget, id: current.id, revision: current.revision },
      );
      await page.getByTestId('settings-nav-git').click();
      await page.getByTestId('settings-nav-environments').click();
      const scope =
        kind === 'http'
          ? 'GET /item, PUT /item'
          : kind === 'nacos'
            ? 'DEFAULT_GROUP/fixture'
            : 'fixture';
      await row.getByRole('button', { name: 'Agent access for ' + kind + ': Not shared' }).click();
      const dialog = pane.getByTestId('environment-access-editor');
      await dialog.getByLabel('Allow agent access').check();
      await dialog.getByLabel('Allowed objects').fill(scope);
      await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
      await dialog.getByRole('button', { name: 'Review and save' }).click();
      await row.getByRole('button', { name: 'Agent access for ' + kind + ': Read only' }).click();
      await expect(dialog.getByLabel('Allowed objects')).toHaveValue(scope);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
    }
  }
  const resources = pane.getByRole('region', { name: 'Resources in Development', exact: true });
  await resources.getByRole('button', { name: 'Search resources' }).click();
  await resources.getByRole('searchbox').fill('redis');
  await expect(resources.locator('article')).toHaveCount(1);
  await expect(resources.locator('.resource-name').filter({ hasText: 'redis' })).toBeVisible();
  await resources.getByRole('searchbox').fill('');
  await pane.getByRole('button', { name: 'New environment', exact: true }).click();
  await pane.getByLabel('Name', { exact: true }).fill('Staging');
  await pane.getByRole('button', { name: 'Save', exact: true }).click();
  await pane.getByRole('tab', { name: 'Staging', exact: true }).click();
  await expect(
    pane
      .getByRole('region', { name: 'Resources in Staging' })
      .getByText('No resources in this environment.'),
  ).toBeVisible();
  await expect(resources).toHaveCount(0);
  await pane.getByRole('tab', { name: 'Development', exact: true }).click();
  await expect(resources.locator('article')).toHaveCount(7);
  await expect(pane.getByRole('tab', { name: 'Staging', exact: true })).toHaveAttribute(
    'aria-selected',
    'false',
  );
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
  await expect(select).toHaveCSS('appearance', 'base-select');
  expect(await select.evaluate((el) => getComputedStyle(el, '::picker(select)').appearance)).toBe(
    'base-select',
  );
  expect(await select.evaluate((el) => getComputedStyle(el, '::picker-icon').display)).toBe('none');
  await expect(select).toHaveCSS('border-top-width', '0px');
  const pill = page.locator('.settings-scope-project');
  const width = await pill.boundingBox();
  expect(width).not.toBeNull();
  expect((await select.boundingBox())?.width).toBeCloseTo(width?.width ?? 0, 0);
  await select.click();
  await select.locator('option:checked').click();
  await expect(select).toBeFocused();
  await expect(pill).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(select).toBeFocused();
  await expect(select).toHaveCSS('outline-style', 'none');
  await expect(pill).toHaveCSS('outline-style', 'solid');
  await select.press('Space');
  await expect(select.locator('option:checked')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(select).toBeFocused();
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
    await expect(pane.getByRole('tab', { name, exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  }
  const targetTab = pane.getByRole('tab', { name: 'Integration 12', exact: true });
  await targetTab.click();
  await targetTab.press('ArrowRight');
  await expect(pane.getByRole('tab', { name: 'Integration 13', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(targetTab).toBeFocused();
  const open = pane.getByRole('button', { name: 'Environment settings for Integration 12' });
  const scroll = pane.getByRole('tablist');
  const before = await scroll.evaluate((el) => el.scrollLeft);
  await open.click();
  await pane.getByRole('menuitem', { name: 'Edit environment', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Edit environment', exact: true });
  await expect(modal).toBeVisible();
  expect(before).toBeGreaterThan(0);
  await expect(modal.getByRole('button', { name: 'Save', exact: true })).toBeInViewport();
  await expect(modal.getByRole('textbox', { name: 'Name', exact: true })).toBeFocused();
  expect(await scroll.evaluate((el) => el.scrollLeft)).toBe(before);
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(await scroll.evaluate((el) => el.scrollLeft)).toBe(before);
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
  await page.getByTestId('settings-nav-git').click();
  await page.getByTestId('settings-nav-environments').click();
  const access = page.getByRole('button', { name: 'Agent access for Order data: Not shared' });
  await access.click();
  const accessEditor = page.getByTestId('environment-access-editor');
  await accessEditor.getByLabel('Allow agent access').check();
  await accessEditor.getByLabel('Allowed tables').fill('products, env_checks');
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(false));
  await accessEditor.getByRole('button', { name: 'Review and save' }).click();
  await expect(accessEditor).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        async (t) =>
          (
            JSON.parse(await window.piarc.environmentResources(t)) as {
              fields: { agentAccess: boolean };
            }[]
          )[0]?.fields.agentAccess,
        target,
      ),
    )
    .toBe(false);
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await accessEditor.getByRole('button', { name: 'Review and save' }).click();
  await expect(
    page.getByRole('button', { name: 'Agent access for Order data: Read only' }),
  ).toBeVisible();
  const saved = await page.evaluate(
    async (t) =>
      JSON.parse(await window.piarc.environmentResources(t)) as {
        config: { tables: string[]; allowWrites: boolean };
        hasSecret: boolean;
      }[],
    target,
  );
  expect(saved[0]?.config.tables).toEqual(['env_checks', 'products']);
  expect(saved[0]?.config.allowWrites).toBe(false);
  expect(saved[0]?.hasSecret).toBe(true);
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
