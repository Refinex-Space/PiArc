// ADR-0104: the accent on the Appearance page. Graphite by default; a preset from the menu
// changes the accent colors app-wide and is saved; "Custom" starts from the accent in use, takes
// a hex color (an invalid one is not saved) and applies it, corrected for contrast; the high-
// contrast mode keeps the default accent.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Page } from '@playwright/test';

import { ACCENT_SWATCHES, COLORS } from '../src/shared/design-tokens.js';
import { expect, test } from './fixtures.js';
import { closeSettings, openSettings } from './settings-panel.js';

async function appearance(userDataDir: string): Promise<Record<string, unknown>> {
  const text = await readFile(path.join(userDataDir, 'settings.json'), 'utf8').catch(() => '{}');
  return (JSON.parse(text) as { appearance?: Record<string, unknown> }).appearance ?? {};
}

function accentState(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    return {
      accent: root.dataset.accent ?? '',
      solid: style.getPropertyValue('--piarc-accent-solid').trim(),
      onAccent: style.getPropertyValue('--piarc-text-on-accent').trim(),
      running: style.getPropertyValue('--piarc-agent-status-running').trim(),
    };
  });
}

test('the accent menu applies presets and a corrected custom color', async ({
  page,
  userDataDir,
}, testInfo) => {
  const settings = await openSettings(page);
  await settings.getByTestId('settings-nav-appearance').click();
  const row = settings.getByTestId('setting-accent');
  await expect(row).toBeVisible();
  const trigger = row.getByTestId('accent-select');
  await expect(trigger).toHaveAttribute('data-accent', 'graphite');
  await expect(trigger).toContainText(/Default|默认/u);
  await settings
    .locator('label')
    .filter({ has: settings.getByTestId('theme-light') })
    .click();
  await expect.poll(async () => (await accentState(page)).accent).toBe('graphite');
  const graphite = await accentState(page);

  await trigger.click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveCount(8);
  await page.screenshot({ path: testInfo.outputPath('accent-menu.png') });
  await menu.getByTestId('accent-orange').click();
  await expect.poll(async () => (await accentState(page)).accent).toBe('orange');
  const orange = await accentState(page);
  expect(orange.solid).not.toBe(graphite.solid);
  // Status dots do not follow the accent.
  expect(orange.running).toBe(graphite.running);
  await expect.poll(() => appearance(userDataDir)).toMatchObject({ accent: 'orange' });

  await trigger.click();
  await page.getByRole('menu').getByTestId('accent-custom').click();
  await expect
    .poll(() => appearance(userDataDir))
    .toMatchObject({
      accent: 'custom',
      accentColor: orange.solid,
    });
  const picker = row.getByTestId('accent-color-picker');
  await picker.click();
  const panel = row.getByRole('dialog');
  const hex = panel.getByTestId('accent-color-input');
  await expect(hex).toHaveValue(orange.solid);
  const filter = panel.getByRole('searchbox');
  await expect(filter).toBeFocused();
  await filter.fill('紫');
  await expect(panel.locator('.palette-family')).toHaveCount(1);
  await filter.fill('PURPLE');
  const shades = panel.locator('.palette-family button');
  await expect(shades).toHaveCount(12);
  await shades.nth(5).focus();
  await settings.keyboard.press('ArrowRight');
  await expect(shades.nth(6)).toBeFocused();
  await settings.keyboard.press('Enter');
  const picked = await shades.nth(6).getAttribute('data-color');
  await expect.poll(async () => (await appearance(userDataDir)).accentColor).toBe(picked);
  await expect(shades.nth(6)).toHaveAttribute('aria-pressed', 'true');
  await filter.fill('not-a-family');
  await expect(panel.getByRole('status')).toBeVisible();
  await filter.fill('');
  await expect(panel.locator('.palette-family')).toHaveCount(9);
  await expect(panel.locator('input[type="color"]')).toHaveCount(1);
  // The OS owns the picker window. Exercise its native accepted-change event here.
  const native = panel.locator('input[type="color"]');
  await native.evaluate((el) => {
    if (!(el instanceof HTMLInputElement)) throw new Error('Missing system color control');
    el.value = '#398164';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect.poll(async () => (await appearance(userDataDir)).accentColor).toBe('#398164');
  await panel.locator('.palette-tools [data-color="#ffffff"]').click();
  await expect.poll(async () => (await appearance(userDataDir)).accentColor).toBe('#ffffff');
  await panel.locator('.palette-presets button').last().click();
  await expect
    .poll(async () => (await appearance(userDataDir)).accentColor)
    .toBe(ACCENT_SWATCHES.purple.light);

  await hex.fill('#12');
  await expect(hex).toHaveAttribute('aria-invalid', 'true');
  await expect
    .poll(async () => (await appearance(userDataDir)).accentColor)
    .toBe(ACCENT_SWATCHES.purple.light);
  await hex.fill('#FFE600');
  await expect.poll(() => appearance(userDataDir)).toMatchObject({ accentColor: '#ffe600' });
  await expect.poll(async () => (await accentState(page)).accent).toBe('custom');
  const custom = await accentState(page);
  // A light yellow is moved until it reads on white, and carries black text.
  expect(custom.solid).not.toBe('#ffe600');
  expect(custom.onAccent).toBe('#000000');
  await page.screenshot({ path: testInfo.outputPath('accent-custom-light.png') });
  await hex.press('Escape');
  await expect(panel).toBeHidden();
  await expect(picker).toBeFocused();

  await settings
    .locator('label')
    .filter({ has: settings.getByTestId('theme-dark') })
    .click();
  await expect.poll(async () => (await accentState(page)).solid).not.toBe(custom.solid);
  await picker.click();
  await expect(hex).toHaveValue('#ffe600');
  await page.screenshot({ path: testInfo.outputPath('accent-custom-dark.png') });
  await row.locator('.settings-row-name').click();
  await expect(panel).toBeHidden();

  // High contrast keeps the default accent.
  await settings
    .locator('label')
    .filter({ has: settings.getByTestId('contrast-high') })
    .click();
  await expect
    .poll(async () => (await accentState(page)).solid)
    .toBe(COLORS.darkHighContrast['accent.solid']);
  await closeSettings(settings);
  await openSettings(page);
  await page.getByTestId('settings-nav-appearance').click();
  await expect(picker).toContainText('#FFE600');
  const column = settings.locator('.settings-column').filter({ has: row });
  await column.evaluate((el) => {
    el.style.maxWidth = '302px';
  });
  // The preset name remains on one line beside the custom color in a narrow settings column.
  const presetName = trigger.locator('span[id]');
  await expect
    .poll(() =>
      presetName.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length;
      }),
    )
    .toBe(1);
  await picker.click();
  await expect(hex).toHaveValue('#ffe600');
  await hex.press('Escape');
  await closeSettings(settings);
});
