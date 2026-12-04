import type { Page } from '@playwright/test';

/** Follow the same single launcher and group menu that a pointer user sees. */
export async function chooseTool(page: Page, id: string): Promise<void> {
  if (id === 'rail') {
    await page.getByTestId('tool-rail').click();
    return;
  }
  const panel = page.getByTestId('tool-panel');
  if ((await panel.isVisible()) && (await panel.getAttribute('aria-expanded')) === 'false')
    await panel.click();
  const choice = page.getByTestId('tool-' + id);
  if (!(await choice.isVisible()))
    await page.locator('[data-testid="tool-add"]:visible').first().click();
  await choice.click();
}

export async function splitTool(
  page: Page,
  id: string,
  target: string,
  edge: string,
): Promise<void> {
  await page.getByTestId('tile-move-' + id).click();
  await page.getByTestId('menu-move-' + target + '-' + edge).click();
}

export async function layoutAction(
  page: Page,
  id: string,
  action: 'maximize' | 'popout',
): Promise<void> {
  await page.getByTestId('tile-layout-' + id).click();
  await page.getByTestId('tile-' + action + '-' + id).click();
}
