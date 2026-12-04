// Drives the same provider configuration and session paths a user takes, with a strict mock
// at both endpoints and synthetic API keys. No pre-seeded Pi provider.
import { closeSettings } from './settings-panel.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { addEndpoint, settingsWindow } from './provider-settings.js';
import {
  expect,
  makeWorkspace,
  openFolder,
  startSession,
  stubMessageBox,
  test,
} from './sessions.js';
import { idle, send } from './t19.js';

test.use({ seedMockModel: false });

/** A loopback port nothing listens on (the discard port; a local model server would use 11434). */
const CLOSED_PORT = 9;

test('two configured endpoints complete tool turns; a text-only model refuses an image', async ({
  app,
  page,
  mock,
  workspaces,
  userDataDir,
}, testInfo) => {
  test.setTimeout(120_000);
  const settings = await settingsWindow(page);
  await addEndpoint(settings, 'relay-a', mock.baseUrl, 'anthropic-messages', 'first\nextra');
  await addEndpoint(settings, 'relay-b', `${mock.baseUrl}/v1`, 'openai-completions', 'second');
  await settings.screenshot({ path: testInfo.outputPath('configured-providers.png') });
  await closeSettings(settings);
  const ws = await makeWorkspace(workspaces, 'model settings', {
    'note.txt': 'A note from the mock workspace.',
  });
  await openFolder(page, app, ws);
  await page.getByTestId('home-model').click();
  // Models from several providers are grouped: one row per provider, its models in a submenu.
  await expect(page.getByTestId('model-provider-relay-a')).toBeVisible();
  await expect(page.getByTestId('model-option-relay-a/first')).toHaveCount(0);
  await page.getByTestId('model-provider-relay-a').click();
  await page.screenshot({ path: testInfo.outputPath('model-menu-grouped.png') });
  await page.getByTestId('model-option-relay-a/first').click();
  await startSession(page, 'Read note.txt', 't21-models');
  await expect(
    page.getByTestId('agent-message').filter({ hasText: 'First protocol read the note.' }),
  ).toBeVisible();
  await idle(page);
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.press(`${mod}+Shift+KeyI`);
  // The search finds a model in any provider without opening its group.
  await page.keyboard.type('second');
  await expect(page.getByTestId('model-provider-relay-a')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('model-menu-search.png') });
  await page.getByTestId('model-option-relay-b/second').click();
  await expect(page.getByTestId('model-switch-confirm')).toBeVisible();
  const effortChoice = page.getByTestId('model-switch-effort');
  const details = page.locator('.model-preview');
  await expect
    .poll(async () => {
      const [choice, preview] = await Promise.all([
        effortChoice.boundingBox(),
        details.boundingBox(),
      ]);
      if (!choice || !preview) return Infinity;
      return Math.abs(choice.x + choice.width - preview.x - preview.width);
    })
    .toBeLessThan(2);
  await expect(effortChoice).toHaveCSS('border-inline-start-width', '0px');
  expect(
    await effortChoice.evaluate((element) => {
      const picker = getComputedStyle(element, '::picker(select)');
      return [picker.borderTopWidth, picker.borderTopStyle, picker.borderRadius, picker.boxShadow];
    }),
  ).toEqual(['1px', 'solid', '18px', 'none']);
  await page.screenshot({ path: testInfo.outputPath('switch-preview.png') });
  await page.getByTestId('model-switch-confirm').click();
  await expect(page.getByTestId('session-model')).toContainText('second');
  await page.keyboard.press(`${mod}+Shift+KeyE`);
  const effortSlider = page.getByRole('slider', { name: 'Effort' });
  await expect(effortSlider).toBeVisible();
  await expect(effortSlider).toHaveAttribute('aria-valuetext', 'Off');
  await expect(effortSlider).toHaveAttribute('max', '0');
  await expect(effortSlider).toBeDisabled();
  await page.keyboard.press('Escape');

  await page.getByTestId('composer-input').evaluate((target) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['image fixture'], 'diagram.png', { type: 'image/png' }));
    target.dispatchEvent(
      new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }),
    );
  });
  await expect(page.getByTestId('composer-problems')).toBeVisible();
  await expect(page.getByTestId('pending-attachment')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('image-refused.png') });
  await send(page, 'Read note.txt again.');
  await expect(
    page.getByTestId('agent-message').filter({ hasText: 'Second protocol read the note.' }),
  ).toBeVisible();
  await idle(page);
  const response = await fetch(`${mock.baseUrl}/_piarc/requests`);
  const records = (await response.json()) as {
    scenario: string;
    format: string;
    body: string;
    violations: unknown[];
  }[];
  const requests = records.filter((r) => r.scenario === 't21-models');
  expect(requests.map((r) => r.format)).toEqual([
    'anthropic_messages',
    'anthropic_messages',
    'openai_chat_completions',
    'openai_chat_completions',
  ]);
  expect(requests.map((r) => (JSON.parse(r.body) as { model: string }).model)).toEqual([
    'first',
    'first',
    'second',
    'second',
  ]);
  for (const record of requests) {
    expect(record.violations).toEqual([]);
    expect(record.body).not.toContain('image_url');
  }
  for (const index of [1, 3])
    expect(requests[index]?.body).toContain('A note from the mock workspace.');
  const config = await readFile(path.join(userDataDir, 'pi', 'models.json'), 'utf8');
  expect(config).toContain('extra');
  expect(config).not.toMatch(/"apiKey":\s*"[0-9a-f]{8}-/u);
});

test('provider settings validate, edit, and remove built-in, cloud, and keyless local configurations', async ({
  app,
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const settings = await settingsWindow(page);
  await stubMessageBox(app, 0);
  for (const [kind, id] of [
    ['builtin', 'anthropic'],
    ['cloud', 'amazon-bedrock'],
    ['local', 'local-models'],
  ] as const) {
    await settings.getByTestId('provider-add').click();
    await settings.getByTestId(`provider-choice-${kind === 'local' ? kind : id}`).click();
    if (kind === 'local') {
      await settings.getByTestId('provider-id').fill(id);
      await settings.getByTestId('provider-url').fill(`http://127.0.0.1:${String(CLOSED_PORT)}/v1`);
      await settings.getByTestId('provider-models').fill('local-one');
      // ADR-0083: nothing listens there, so the model list cannot be fetched.
      await settings.getByTestId('provider-discover').click();
      await expect(settings.getByTestId('provider-discover-failed')).toBeVisible({
        timeout: 30_000,
      });
    } else {
      if (kind === 'cloud') await settings.getByTestId('provider-region').fill('us-east-1');
      await settings
        .getByTestId('provider-key')
        .fill(kind === 'builtin' ? 'sk-ant-oat-test-only' : '');
      await settings.getByTestId('provider-save').click();
      await expect(settings.getByTestId('provider-key')).toHaveAttribute('aria-invalid', 'true');
      await settings.screenshot({ path: testInfo.outputPath(`${kind}-field-error.png`) });
      await settings.getByTestId('provider-key').fill(randomUUID());
    }
    await settings.getByTestId('provider-save').click();
    // Edit and remove sit in the row's "…" menu (ADR-0101).
    await settings.getByTestId(`provider-more-${id}`).click();
    await settings.getByTestId(`provider-edit-${id}`).click();
    await expect(settings.getByTestId('provider-key')).toHaveValue('');
    if (kind === 'local')
      await settings.getByTestId('provider-models').fill('local-one\nlocal-two');
    else if (kind === 'cloud') await settings.getByTestId('provider-region').fill('us-west-2');
    else await settings.getByTestId('provider-key').fill(randomUUID());
    await settings.getByTestId('provider-save').click();
    if (kind === 'local') {
      // ADR-0083: the test reaches nothing and offers the proxy settings; turned off, the row
      // stays listed and marked.
      await settings.getByTestId(`provider-test-${id}`).click();
      const result = settings.getByTestId(`provider-test-result-${id}`);
      await expect(result).toHaveAttribute('data-ok', 'false', { timeout: 60_000 });
      await settings.getByTestId(`provider-enabled-${id}`).uncheck();
      await expect(settings.getByTestId(`provider-row-${id}`)).toHaveClass(/is-off/u);
      await settings.screenshot({ path: testInfo.outputPath('local-off.png') });
      await settings.getByTestId(`provider-enabled-${id}`).check();
    }
    await settings.getByTestId(`provider-more-${id}`).click();
    await settings.getByTestId(`provider-delete-${id}`).click();
    await expect(settings.getByTestId(`provider-row-${id}`)).toHaveCount(0);
  }
});
