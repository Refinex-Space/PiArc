import type { BrowserWindow } from 'electron';
import { expect, test } from './sessions.js';
import { readClipboard, withSavedClipboard } from './transcript.js';
import { prefer } from './t19.js';
import { cellPoint, frameRequests, openPanel, run, rowOf, waitForPanel } from './terminal-panel.js';

test('editing keys preserve a pointer focus origin and keyboard entry marks the active tab', async ({
  app,
  page,
  workspaces,
}, info) => {
  await openPanel(app, page, workspaces);
  const surface = page.getByTestId('terminal-surface');
  const tab = page.getByTestId('terminal-tab').filter({ visible: true }).first();
  await expect(page.getByTestId('terminal-input')).toBeFocused();
  await page.screenshot({ path: info.outputPath('keyboard-entry.png') });
  await expect(surface).toHaveCSS('outline-style', 'none');
  await expect(tab).toHaveCSS('outline-style', 'solid');
  await page.emulateMedia({ forcedColors: 'active' });
  await expect(tab).toHaveCSS('outline-width', '2px');
  await expect(surface).toHaveCSS('outline-style', 'none');
  await page.emulateMedia({ forcedColors: 'none' });
  await page.getByTestId('terminal-canvas').click();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('terminal-input')).toBeFocused();
  await expect(tab).toHaveCSS('outline-style', 'none');
  await expect(surface).toHaveCSS('outline-style', 'none');
});

test('ordinary arrow input preserves the terminal background at presentation time', async ({
  app,
  page,
  workspaces,
}, info) => {
  await openPanel(app, page, workspaces);
  const canvas = page.getByTestId('terminal-canvas');
  for (const theme of ['light', 'dark'] as const) {
    await prefer(page, { key: 'appearance.theme', value: theme });
    await expect(page.locator('html')).toHaveAttribute('data-color-mode', theme);
    const sampler = await canvas.evaluateHandle(async (el, light) => {
      if (!(el instanceof HTMLCanvasElement)) throw new Error('missing terminal canvas');
      const ctx = el.getContext('2d');
      if (ctx === null) throw new Error('missing terminal context');
      const sample = () =>
        [0.25, 0.5, 0.75].map((fraction) =>
          [
            ...ctx.getImageData(
              Math.floor(el.width * fraction),
              Math.floor(el.height * (0.52 + fraction / 2)),
              1,
              1,
            ).data,
          ].join(','),
        );
      const next = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            resolve();
          }),
        );
      for (let i = 0; i < 120; i++) {
        await next();
        const [r = 0, g = 0, b = 0, a = 0] = (sample()[0] ?? '').split(',').map(Number);
        if (a === 255 && r + g + b > 384 === light) break;
      }
      const expected = sample();
      let frames = 0,
        changed = 0,
        token = 0;
      const tick = () => {
        frames++;
        if (sample().every((rgb, i) => rgb !== expected[i])) changed++;
        token = requestAnimationFrame(tick);
      };
      tick();
      return () => {
        cancelAnimationFrame(token);
        return { frames, changed, expected };
      };
    }, theme === 'light');
    await canvas.click();
    for (let i = 0; i < 100; i++) {
      if (i === 36) await page.keyboard.type('abcd');
      if (i >= 76) await page.keyboard.down('ArrowLeft');
      else await page.keyboard.press(i % 2 === 0 ? 'ArrowLeft' : 'ArrowRight');
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => {
              resolve();
            }),
          ),
      );
    }
    await page.keyboard.up('ArrowLeft');
    await page.keyboard.press('Control+u');
    const result = await sampler.evaluate((stop) => stop());
    await sampler.dispose();
    await info.attach(theme, { body: JSON.stringify(result), contentType: 'application/json' });
    console.log(theme, result);
    expect(result.frames).toBeGreaterThanOrEqual(100);
    expect(result.changed).toBe(0);
    const background = await canvas.evaluate(
      (el) => getComputedStyle(el.closest('.terminal-surface') ?? el).backgroundColor,
    );
    const rgb = (background.match(/\d+/gu) ?? []).slice(0, 3).join(',') + ',255';
    expect(result.expected).toEqual([rgb, rgb, rgb]);
  }
});

test('a hovered shell command attaches only its snapshot to the private terminal owner', async ({
  app,
  page,
  workspaces,
}, info) => {
  await openPanel(app, page, workspaces);
  if (process.platform === 'win32') {
    await page.getByTestId('terminal-new').click();
    await page.getByTestId('terminal-profile-gitBash').click();
  }
  const editor = page.getByTestId('composer-input');
  const sent = await page.getByTestId('user-message').count();
  await editor.fill('draft to keep');
  await page.getByTestId('terminal-canvas').click();
  await run(page, "printf 'first-%s\\n' output");
  await run(page, "printf 'other-%s\\n' output");
  await waitForPanel(
    page,
    (text) => text.split('\n').includes('other-output'),
    'second command output',
  );
  const first = await cellPoint(page, 1, await rowOf(page, 'first-output'));
  const second = await cellPoint(page, 1, await rowOf(page, 'other-output'));
  const action = page.getByTestId('terminal-command-action');
  await page.mouse.move(second.x, second.y);
  await expect(action).toBeVisible();
  const secondId = await action.getAttribute('data-command');
  await page.mouse.move(first.x, first.y);
  if (secondId === null) throw new Error('missing command identity');
  await expect(action).not.toHaveAttribute('data-command', secondId);
  await action.hover();
  await expect(action).toBeVisible();
  await page.screenshot({ path: info.outputPath('command-hover.png') });
  await action.click();
  const snippet = editor.locator('[data-piarc-snippet]');
  await expect(snippet).toHaveCount(1);
  await expect(snippet).toHaveAttribute('title', /first-output/);
  await expect(snippet).not.toHaveAttribute('title', /other-output/);
  await expect(snippet).toHaveAttribute('title', /Exit code 0|退出码 0/);
  await expect(editor).toContainText('draft to keep');
  await expect(page.getByTestId('terminal-share')).not.toBeChecked();
  const terminal = Number(await page.getByTestId('terminal-surface').getAttribute('data-terminal'));
  const record = await app.evaluate(
    (_electron, id) => globalThis.__piarcTestHooks?.core.terminalInfo(id),
    terminal,
  );
  expect(JSON.parse(record ?? '{}')).toMatchObject({ shared: false });
  await page.screenshot({ path: info.outputPath('command-attached.png') });
  await snippet.click();
  await expect(page.getByTestId('snippet-preview')).toContainText('first-output');
  await page.keyboard.press('Escape');
  await snippet.getByRole('button', { name: /Remove|移除/ }).click();
  await expect(snippet).toHaveCount(0);
  await expect(editor).toContainText('draft to keep');
  await page.getByTestId('terminal-canvas').click();
  await page.mouse.move(first.x, first.y);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+L' : 'Control+Shift+L');
  await expect(snippet).toHaveAttribute('title', /first-output/);
  await expect(page.getByTestId('terminal-share')).not.toBeChecked();
  await expect(page.getByTestId('user-message')).toHaveCount(sent);

  const win = await app.browserWindow(page);
  await win.evaluate((w: BrowserWindow) => {
    w.setContentSize(1450, 850);
  });
  await page.getByTestId('terminal-canvas').click();
  await run(page, "printf 'choose %s\\n' selection");
  await waitForPanel(
    page,
    (text) => text.split('\n').includes('choose selection'),
    'selection target',
  );
  const target = await cellPoint(page, 9, await rowOf(page, 'choose selection'));
  await page.mouse.dblclick(target.x, target.y);
  await expect(action).toHaveAccessibleName(/Add Selection|添加选区/);
  await action.click();
  await expect(editor.locator('.snippet-chip').last()).toHaveAttribute('title', 'selection');
  await expect(editor.locator('.snippet-chip')).toHaveCount(2);
});

test('long history and a running command stay responsive, and alternate screen owns the pointer', async ({
  app,
  page,
  workspaces,
}, info) => {
  await openPanel(app, page, workspaces);
  if (process.platform === 'win32') {
    await page.getByTestId('terminal-new').click();
    await page.getByTestId('terminal-profile-gitBash').click();
  }
  await run(page, "printf 'archive-%s\\n' fixture");
  await waitForPanel(
    page,
    (text) => text.split('\n').includes('archive-fixture'),
    'scrollback source',
  );
  await run(page, "awk 'BEGIN { for(i=0;i<120;i++) print i }'");
  await waitForPanel(page, (text) => text.split('\n').includes('119'), 'scrollback created');
  await page.getByTestId('terminal-find').click();
  await page.getByTestId('terminal-find-input').fill('archive-fixture');
  await waitForPanel(
    page,
    (text) => text.split('\n').includes('archive-fixture'),
    'historical output in viewport',
  );
  await page.getByTestId('terminal-find-input').press('Escape');
  const history = await cellPoint(page, 2, await rowOf(page, 'archive-fixture'));
  await page.mouse.move(history.x, history.y);
  await page.getByTestId('terminal-command-action').click();
  await expect(page.locator('.snippet-chip')).toHaveAttribute('title', /archive-fixture/);
  await page.getByTestId('terminal-canvas').click();
  await run(page, 'ls -l');
  await run(page, 'git status');
  await run(page, "awk 'BEGIN {for(i=0;i<12000;i++) print i}'");
  await run(page, "printf 'pending-%s\\n' result; read -r answer");
  await waitForPanel(page, (t) => t.split('\n').includes('pending-result'), 'partial output');
  const pt = await cellPoint(page, 1, await rowOf(page, 'pending-result'));
  const action = page.getByTestId('terminal-command-action');
  await page.mouse.move(pt.x, pt.y);
  await expect(action).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => globalThis.__piarcTerminalPanel?.stats().framesRequested))
    .toBeGreaterThan(0);
  const before = await frameRequests(app);
  const start = performance.now();
  for (let i = 0; i < 100; i++) await page.mouse.move(pt.x + (i % 5), pt.y);
  const elapsed = performance.now() - start;
  const pulls = (await frameRequests(app)) - before;
  await info.attach('hover-cost', {
    body: JSON.stringify({ lines: 12000, moves: 100, elapsed, pulls }),
    contentType: 'application/json',
  });
  console.log('hover', { moves: 100, elapsed, pulls });
  expect(pulls).toBeLessThan(16);
  await action.click();
  await expect(page.locator('.snippet-chip').last()).toHaveAttribute('title', /Running|运行中/);
  await expect(page.locator('.snippet-chip').last()).toHaveAttribute('title', /pending-result/);
  const canvas = page.getByTestId('terminal-canvas');
  await canvas.click();
  await page.keyboard.press('Enter');
  await run(page, "printf '\\033[?1049hTUI-%s\\n' screen; read -r answer; printf '\\033[?1049l'");
  await waitForPanel(page, (text) => text.includes('TUI-screen'), 'alternate screen');
  await page.mouse.move(pt.x, pt.y);
  await expect(action).toHaveCount(0);
  await page.keyboard.press('Enter');
});

test('BEL leaves the canvas stable and explicit DEC reverse video remains visible', async ({
  app,
  page,
  workspaces,
}) => {
  await openPanel(app, page, workspaces);
  if (process.platform === 'win32') {
    await page.getByTestId('terminal-new').click();
    await page.getByTestId('terminal-profile-gitBash').click();
  }
  await prefer(page, { key: 'appearance.theme', value: 'light' });
  const pixel = () =>
    page.getByTestId('terminal-canvas').evaluate((el) => {
      if (!(el instanceof HTMLCanvasElement)) throw new Error('missing canvas');
      return el.getContext('2d')?.getImageData(el.width - 4, el.height - 4, 1, 1).data[0];
    });
  await expect.poll(pixel).toBeGreaterThan(200);
  await run(page, "printf '\\a'; printf 'bell-%s\\n' done");
  await waitForPanel(page, (text) => text.split('\n').includes('bell-done'), 'bell command');
  expect(await pixel()).toBeGreaterThan(200);
  await run(page, "printf '\\033[?5h'; read -r answer; printf '\\033[?5l'");
  await expect.poll(pixel).toBeLessThan(100);
  await page.keyboard.press('Enter');
  await expect.poll(pixel).toBeGreaterThan(200);
});

test('the terminal action contains its keycap and the draft chip previews and removes inline', async ({
  app,
  page,
  workspaces,
}, info) => {
  await openPanel(app, page, workspaces);
  if (process.platform === 'win32') {
    await page.getByTestId('terminal-new').click();
    await page.getByTestId('terminal-profile-gitBash').click();
  }
  await prefer(page, { key: 'language', value: 'zh-CN' });
  const editor = page.getByTestId('composer-input');
  await editor.fill('检查这次输出');
  await page.getByTestId('terminal-canvas').click();
  await run(page, "printf '%s\\n' alpha beta gamma delta");
  await waitForPanel(page, (t) => t.split('\n').includes('delta'), 'four output rows');
  const action = page.getByTestId('terminal-command-action');
  const point = await cellPoint(page, 2, await rowOf(page, 'beta'));
  await page.mouse.move(point.x, point.y);
  await expect(action).toBeVisible();
  const initialFill = await action.evaluate((el) => getComputedStyle(el).backgroundColor);
  const keyFill = await action
    .locator('kbd')
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  await action.hover();
  await expect(action).not.toHaveCSS('background-color', initialFill);
  await expect(action.locator('kbd')).not.toHaveCSS('background-color', keyFill);
  const padding = await action.evaluate((el) => {
    const key = el.querySelector('kbd');
    if (!key) throw new Error('missing shortcut');
    const outer = el.getBoundingClientRect(),
      inner = key.getBoundingClientRect();
    return Math.min(inner.top - outer.top, outer.bottom - inner.bottom, outer.right - inner.right);
  });
  await page
    .getByTestId('terminal-surface')
    .screenshot({ path: info.outputPath('action-light.png') });
  expect.soft(padding, 'keycap has breathing room on all visible edges').toBeGreaterThanOrEqual(3);
  await action.click();
  const chip = editor.locator('.snippet-chip');
  await expect(chip).toHaveCount(1);
  expect.soft(await chip.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
  const remove = chip.getByRole('button', { name: /移除/ });
  await expect(remove).toHaveCount(1);
  await chip.hover();
  await expect(remove).toBeVisible();
  await chip.locator('.terminal-snippet-open').click();
  const preview = page.getByTestId('snippet-preview');
  await expect(preview).toContainText('gamma');
  const box = await preview.boundingBox(),
    anchor = await chip.boundingBox();
  if (!box || !anchor) throw new Error('missing preview geometry');
  expect(box.y + box.height).toBeLessThanOrEqual(anchor.y);
  const expectedText = await chip.getAttribute('title');
  await withSavedClipboard(app, async () => {
    await preview.getByRole('button', { name: '复制', exact: true }).click();
    await expect.poll(() => readClipboard(app)).toBe(expectedText);
  });
  await preview.screenshot({ path: info.outputPath('snapshot-light.png') });
  await page
    .getByTestId('composer')
    .screenshot({ path: info.outputPath('composer-reference.png') });
  await page.screenshot({ path: info.outputPath('reference-and-preview.png') });
  await prefer(page, { key: 'appearance.theme', value: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-color-mode', 'dark');
  await expect(preview).toBeVisible();
  await preview.screenshot({ path: info.outputPath('snapshot-dark.png') });
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await remove.focus();
  await page.keyboard.press('Space');
  await expect(chip).toHaveCount(0);
  expect(await editor.textContent()).toBe('检查这次输出');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(chip).toHaveCount(1);
  await chip.locator('.terminal-snippet-open').press('Enter');
  await expect(preview).toBeVisible();
  await page.getByTestId('terminal-canvas').click();
  await expect(preview).toHaveCount(0);
});
