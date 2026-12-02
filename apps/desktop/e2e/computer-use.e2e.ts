// Development packages intentionally have no permission host. Check this through the
// normal settings entry point and renderer bridge, without touching a real desktop.
import { expect, test } from './sessions.js';
import { openSettings } from './settings-panel.js';

test('computer settings start off and a debugging build cannot discover local apps', async ({
  page,
}, info) => {
  const panel = await openSettings(page);
  const computer = panel.getByTestId('settings-nav-computer');
  await computer.click();
  const refresh = panel
    .locator('.settings-block-head')
    .getByRole('button', { name: /refresh|刷新/i });
  await expect(refresh).toBeVisible();
  await refresh.focus();
  await refresh.press('Enter');
  const switches = panel.getByTestId('settings-window').getByRole('checkbox');
  await expect(switches.first()).not.toBeChecked();
  await expect(switches.first()).toBeDisabled();
  await expect(switches.nth(1)).toBeDisabled();
  const state = await page.evaluate(() => window.piarc.computerAdmin({ op: 'status' }));
  expect(JSON.parse(state)).toMatchObject({ enabled: false, available: false, state: 'disabled' });
  const rows = await page.evaluate(() =>
    window.piarc.computerAdmin({ op: 'search', workspace: 'fixture', query: 'test' }),
  );
  expect(JSON.parse(rows)).toEqual([]);
  await panel
    .getByTestId('settings-window')
    .screenshot({ path: info.outputPath('computer-settings.png') });
});
