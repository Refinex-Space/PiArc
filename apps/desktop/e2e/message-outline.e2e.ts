import { chooseTool } from './session-tools.js';
import { writeHistoryFixture } from '../../../scripts/bench/t18-cold-start.mjs';
import {
  expect,
  focusMain,
  makeWorkspace,
  openFolder,
  row,
  startSession,
  test,
} from './sessions.js';
import { idle, prefer } from './t19.js';

test('the conversation outline previews and locates virtual messages, and follows the pane width', async ({
  app,
  page,
  userDataDir,
  workspaces,
}, testInfo) => {
  const workspace = await makeWorkspace(workspaces, 'outline');
  const id = await writeHistoryFixture(userDataDir, workspace, 0, 1040);
  await prefer(page, { key: 'language', value: 'en' });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1680, 800),
  );
  await openFolder(page, app, workspace);
  await startSession(page, 'Open the example', 't19-chat');
  await idle(page);
  const nav = page.getByRole('navigation', { name: 'Conversation outline' });
  await expect(nav).toHaveCount(0);
  await row(page, id).click();
  const marker = (n: number) =>
    nav.getByRole('button', {
      name: `Jump to Task 1: update build script ${String(n)}`,
      exact: true,
    });
  const question = (n: number) =>
    page
      .getByTestId('user-message')
      .getByText(`Task 1: update build script ${String(n)}`, { exact: true });
  await expect(marker(1038)).toHaveAttribute('aria-current', 'location');
  const pane = await page.getByTestId('conversation').boundingBox();
  const outline = await nav.boundingBox();
  if (!pane || !outline) throw new Error('Missing conversation geometry');
  expect(Math.abs(outline.y + outline.height / 2 - pane.y - pane.height / 2)).toBeLessThan(2);
  expect(await nav.getByRole('button').count()).toBeLessThan(40);
  await expect(question(1038)).toBeInViewport();
  await focusMain(app);
  await marker(1032).hover();
  const preview = nav.getByRole('tooltip');
  await expect(preview).toContainText('build script 1032');
  await expect(preview).toContainText('Parsed the input.');
  await expect(preview).toContainText('Updated build script 1032.');
  await page.screenshot({ path: testInfo.outputPath('outline-wide.png'), animations: 'disabled' });
  await marker(1032).click();
  await expect(question(1032)).toBeInViewport();
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-following', 'false');

  // The initial page starts at item 40. Jump there while the article is unmounted.
  await expect(question(40)).toHaveCount(0);
  await marker(1032).focus();
  await page.keyboard.press('Home');
  await expect(marker(40)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(question(40)).toBeInViewport();
  // Reaching the old top prepends the first 40 items. The target stays in view.
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-loading-earlier', 'false');
  await expect(marker(40)).toHaveAttribute('aria-current', 'location');
  await marker(40).focus();
  await page.keyboard.press('Home');
  await expect(marker(0)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(marker(2)).toBeFocused();
  await expect(preview).toContainText('build script 2');
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await prefer(page, { key: 'appearance.reduceMotion', value: 'on' });
  await page.keyboard.press('Enter');
  await expect(question(2)).toBeInViewport();
  await expect(marker(2)).toHaveAttribute('aria-current', 'location');

  await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 3);
  await page.mouse.wheel(0, 900);
  await expect(marker(2)).not.toHaveAttribute('aria-current', 'location');
  await expect(nav.locator('[aria-current="location"]')).toHaveCount(1);

  // Keep the window fixed while the tool pane consumes the left gutter.
  if (await page.getByTestId('panel-area-rail').isVisible()) await chooseTool(page, 'rail');
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1324, 800);
  });
  await expect(nav).toBeVisible();
  await chooseTool(page, 'rail');
  await expect(nav).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('outline-narrow.png') });
  await chooseTool(page, 'rail');
  await expect(nav).toBeVisible();
  await page.getByTestId('back-to-bottom').click();
  await expect(marker(1038)).toHaveAttribute('aria-current', 'location');
});
