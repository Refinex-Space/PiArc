// The composer's popups share the app's look on every platform: thumb-only scrollbars, a
// pointer over their rows, descriptions beside the list or above/below the row, and `/`
// palette groups that read as groups (a sticky heading, a hairline between them).
// Screenshots go to tmp/evidence/<task>/ with PIARC_EVIDENCE_TASK set.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';

import { expect, makeWorkspace, openFolder, test } from './sessions.js';
import { idle, openSession, prefer, typeInComposer } from './t19.js';

const SKILLS = Object.fromEntries(
  Array.from({ length: 14 }, (_, i) => {
    const name = `skill-${String(i + 1).padStart(2, '0')}`;
    return [
      `.claude/skills/${name}/SKILL.md`,
      `---\ndescription: Does task number ${String(i + 1)} with a description long enough to need a tooltip to read it all\n---\nDo it.\n`,
    ];
  }),
);
const FILES = {
  ...SKILLS,
  '.piarc/commands/release.md': '---\ndescription: Cut a release\n---\nRelease the build.\n',
  ...Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [`docs/note-${String(i)}.md`, `Note ${String(i)}`]),
  ),
};

/** Prefer the side of the list with room. At narrow widths keep the whole row readable. */
async function expectTooltipBeside(page: Page, list: Locator, row: Locator): Promise<void> {
  const tip = page.locator('.tooltip[data-placed="true"]');
  await expect(tip).toBeVisible();
  const [t, l, r, viewport] = await Promise.all([
    tip.boundingBox(),
    list.boundingBox(),
    row.boundingBox(),
    page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
  ]);
  if (!t || !l || !r) throw new Error('Missing tooltip or option geometry');
  expect(t.x).toBeGreaterThanOrEqual(0);
  expect(t.x + t.width).toBeLessThanOrEqual(viewport.width);
  expect(t.y).toBeGreaterThanOrEqual(0);
  expect(t.y + t.height).toBeLessThanOrEqual(viewport.height);
  if (l.x + l.width + 6 + t.width <= viewport.width - 8) {
    expect(t.x).toBeGreaterThanOrEqual(l.x + l.width);
  } else if (l.x - 6 - t.width >= 8) {
    expect(t.x + t.width).toBeLessThanOrEqual(l.x);
  } else {
    expect(t.y + t.height <= r.y || t.y >= r.y + r.height).toBe(true);
    return;
  }
  expect(t.y).toBeLessThan(r.y + r.height);
  expect(t.y + t.height).toBeGreaterThan(r.y);
}

test('the / palette: sticky group headings, pointer rows, descriptions beside the list', async ({
  app,
  page,
  workspaces,
}, info) => {
  await openSession(app, page, workspaces, 'popups', 't37-chat#palette', 'Hello', FILES);
  await idle(page);
  await typeInComposer(page, '/');
  const popup = page.getByTestId('command-popup');
  await expect(popup).toBeVisible();
  const option = popup.locator('[data-command="skill-02"]');
  await expect(option).toHaveCSS('cursor', 'pointer');
  // Neighbouring rows keep a gap, so a hovered row never merges with the selected one.
  const gap = await popup.evaluate((el) => {
    const rows = [...el.querySelectorAll('[role="option"]')].map((r) => r.getBoundingClientRect());
    return Math.min(...rows.slice(1).map((r, i) => r.top - (rows[i]?.bottom ?? 0)));
  });
  expect(gap).toBeGreaterThanOrEqual(2);
  // Hovering scrolls the row into view first; that scroll closes any bubble, and the next
  // move over the row opens it.
  await option.hover();
  const box = await option.boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2);
  await expectTooltipBeside(page, popup, option);
  await page.screenshot({ path: info.outputPath('palette-tooltip.png') });

  // A later group starts with a hairline; scrolled into it, its heading stays at the top.
  await expect(popup.locator('.command-section').nth(1)).toHaveCSS('border-top-style', 'solid');
  await popup.evaluate((el) => {
    const row = el.querySelector('[data-command="skill-12"]');
    if (!row) throw new Error('Missing skill row');
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top;
  });
  const stuck = await popup.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    return [...el.querySelectorAll('[data-testid="command-group"]')].some(
      (g) => Math.abs(g.getBoundingClientRect().top - top) <= 2,
    );
  });
  expect(stuck).toBe(true);
  // The stuck heading covers the list's top edge: nothing scrolled shows above it.
  const covered = await popup.evaluate((el) => {
    const label = el.querySelector('[data-source="projectClaude"] .command-group-label');
    return (label?.getBoundingClientRect().top ?? Infinity) - el.getBoundingClientRect().top;
  });
  expect(covered).toBeLessThanOrEqual(0.5);
  // Stuck, the heading ends in a hairline.
  await expect(popup.locator('[data-source="projectClaude"] .command-group-label')).not.toHaveCSS(
    'border-bottom-color',
    'rgba(0, 0, 0, 0)',
  );
  await page.mouse.move(0, 0);
  await popup.hover();
  await page.screenshot({ path: info.outputPath('palette-scrolled.png') });

  // When the full-width list leaves no side gutter, the tooltip must still clear its row.
  await page.setViewportSize({ width: 500, height: 680 });
  await page.mouse.move(0, 0);
  await option.hover();
  const narrowRow = await option.boundingBox();
  if (narrowRow)
    await page.mouse.move(
      narrowRow.x + narrowRow.width / 2 + 2,
      narrowRow.y + narrowRow.height / 2,
    );
  await expectTooltipBeside(page, popup, option);
  await page.keyboard.press('Escape');

  // The @ list: pointer rows, the same scrollbar.
  await typeInComposer(page, '@note');
  const mentions = page.getByTestId('mention-popup');
  await expect(mentions.getByRole('option').first()).toBeVisible();
  await expect(mentions.getByRole('option').first()).toHaveCSS('cursor', 'pointer');
  await expect(mentions).toHaveCSS('row-gap', '2px');
  await mentions.hover();
  await page.screenshot({ path: info.outputPath('mention-popup.png') });
});

test('the + panel is a single grouped list anchored to the composer, with inline skill descriptions', async ({
  app,
  page,
  workspaces,
}, info) => {
  await prefer(page, { key: 'language', value: 'zh-CN' });
  const ws = await makeWorkspace(workspaces, 'plus panel', FILES);
  await openFolder(page, app, ws);
  const trigger = page.getByTestId('composer-add');
  await trigger.click();
  const panel = page.getByTestId('composer-add-panel');
  await expect(panel).toBeVisible();
  const row = panel.getByRole('menuitem', { name: /^skill-03 .+项目（.claude）$/u });
  await expect(row).toBeVisible();
  await expect(row).toHaveCSS('cursor', 'pointer');
  await expect(row).toHaveAccessibleDescription(/Does task number 3/u);
  await expect(row.locator('.composer-add-source')).toHaveText('项目（.claude）');
  await expect(
    panel
      .getByRole('menuitem', { name: /^piarc-word .+PiArc 内置技能$/u })
      .locator('.composer-add-source'),
  ).toHaveText('PiArc 内置技能');
  await expect(row).toHaveAccessibleDescription(/skill-03[/\\]SKILL\.md/u);
  await expect(row).not.toHaveAttribute('title');
  await row.hover();
  await expect(page.locator('.tooltip[data-placed="true"]')).toContainText('SKILL.md');
  await expect(page.getByRole('menu')).toHaveCount(1);
  const card = await page.locator('.composer-box').boundingBox();
  const rect = await panel.boundingBox();
  if (!card || !rect) throw new Error('Missing composer geometry');
  expect(rect.width).toBeCloseTo(card.width, 0);
  expect(rect.x).toBeCloseTo(card.x, 0);
  expect(rect.y + rect.height).toBeLessThanOrEqual(card.y);
  expect(await panel.getByRole('menu').evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
    true,
  );
  await page.screenshot({ path: info.outputPath('plus-panel-skills.png') });
  await page.keyboard.press('End');
  await expect(panel.getByTestId('menu-manage-skills')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(panel.getByTestId('menu-attach')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await row.click();
  await expect(panel).toHaveCount(0);
  const input = page.getByTestId('home-input');
  await expect(input).toContainText('skill-03');
  await input.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('前后');
  await page.keyboard.press('ArrowLeft');
  await trigger.click();
  await row.click();
  await expect(input).toHaveText('/skill-03 前/skill-03 后');
});

test('the add panel covers the location tray and gives names priority over descriptions on the global scrollbar', async ({
  app,
  page,
  workspaces,
}, info) => {
  const name = 'workspace-integration-validation';
  const description = 'Validate local project changes and report evidence. '.repeat(12).trim();
  const workspace = await makeWorkspace(workspaces, 'Add panel layout', {
    ...FILES,
    [`.claude/skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${description}\n---\nValidate the project.\n`,
  });
  await openFolder(page, app, workspace);
  const tray = page.getByTestId('composer-tray');
  const card = page.locator('.composer-box');
  const trigger = page.getByTestId('composer-add');
  await expect(tray).toBeVisible();
  const trayBox = await tray.boundingBox();
  if (!trayBox) throw new Error('Missing location tray');
  await trigger.click();
  const panel = page.getByTestId('composer-add-panel');
  const rect = await panel.boundingBox();
  const cardRect = await card.boundingBox();
  if (!rect || !cardRect) throw new Error('Missing panel geometry');
  expect.soft(cardRect.y - rect.y - rect.height).toBeGreaterThanOrEqual(0);
  expect.soft(cardRect.y - rect.y - rect.height).toBeLessThanOrEqual(8);
  expect
    .soft(
      await panel.evaluate(
        (el, r) =>
          el.contains(
            document.elementFromPoint(
              r.x + r.width / 2,
              (r.y + Math.min(r.y + r.height, el.getBoundingClientRect().bottom)) / 2,
            ),
          ),
        trayBox,
      ),
    )
    .toBe(true);
  const row = panel.getByTestId('menu-skill-' + name);
  const source = await row.locator('.composer-add-source').innerText();
  await expect(row).toHaveAccessibleName([name, description, source].join(' '));
  await row.hover();
  const label = row.locator('.composer-add-name'),
    hint = row.locator('.composer-add-hint');
  expect.soft(await label.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  expect.soft(await hint.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
  const menu = panel.getByRole('menu');
  await expect.soft(menu).toHaveCSS('scrollbar-width', 'auto');
  expect
    .soft(
      await menu.evaluate((e) => {
        const track = getComputedStyle(e, '::-webkit-scrollbar-track');
        return [track.backgroundColor, track.borderInlineStartWidth, track.borderInlineEndWidth];
      }),
    )
    .toEqual(['rgba(0, 0, 0, 0)', '0px', '0px']);
  await page.screenshot({ path: info.outputPath('add-panel-layout.png') });
  await page.keyboard.press('Escape');
  await expect(tray).toBeVisible();
  await expect(trigger).toBeFocused();
});

test('file and command suggestions align with the input card and keep the editor focused', async ({
  app,
  page,
  workspaces,
}, info) => {
  const workspace = await makeWorkspace(workspaces, 'Suggestion panel layout', FILES);
  await openFolder(page, app, workspace);
  const editor = page.getByTestId('home-input');
  const tray = page.getByTestId('composer-tray');
  for (const [text, id] of [
    ['@note', 'mention-popup'],
    ['/', 'command-popup'],
  ] as const) {
    await editor.click();
    await editor.press('ControlOrMeta+a');
    await editor.press('Backspace');
    await expect(editor).toHaveText('');
    await editor.pressSequentially(text);
    const list = page.getByTestId(id);
    await expect(list.getByRole('option').first()).toBeVisible();
    const rect = await list.boundingBox();
    const card = await page.locator('.composer-box').boundingBox();
    if (!rect || !card) throw new Error('Missing suggestion list or composer');
    expect.soft(Math.abs(card.width - rect.width)).toBeLessThanOrEqual(2);
    expect.soft(Math.abs(card.x - rect.x)).toBeLessThanOrEqual(1);
    expect.soft(card.y - rect.y - rect.height).toBeLessThanOrEqual(8);
    expect.soft(card.y - rect.y - rect.height).toBeGreaterThanOrEqual(0);
    await expect(editor).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(list.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({ path: info.outputPath(id + '-home.png') });
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(editor).toBeFocused();
    await expect(tray).toBeVisible();
  }

  await editor.press('ControlOrMeta+a');
  await editor.press('Backspace');
  await editor.pressSequentially('/@');
  await expect(page.getByTestId('mention-popup')).toBeVisible();
  await expect(page.getByRole('listbox')).toHaveCount(1);
  await page.getByTestId('composer-add').click();
  await expect(page.getByTestId('composer-add-panel')).toBeVisible();
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(editor).toHaveText('/@');
});

test('changing effort keeps the slider open for another choice until an outside click', async ({
  app,
  page,
  workspaces,
  userDataDir,
}) => {
  const file = path.join(userDataDir, 'pi', 'models.json');
  const directory = JSON.parse(await readFile(file, 'utf8')) as {
    providers: Record<string, { models: { reasoning: boolean }[] }>;
  };
  for (const provider of Object.values(directory.providers))
    for (const model of provider.models) model.reasoning = true;
  await writeFile(file, JSON.stringify(directory));
  await openSession(app, page, workspaces, 'reasoning levels', 't19-chat', 'Hello');
  await idle(page);
  const trigger = page.getByTestId('session-effort');
  await trigger.click();
  const slider = page.getByRole('slider', { name: 'Effort' });
  await expect(slider).toBeEnabled();
  const box = await slider.boundingBox();
  if (!box) throw new Error('Missing effort slider');
  await page.mouse.click(box.x + box.width - 2, box.y + box.height / 2);
  await expect(slider).toBeVisible();
  const highest = await slider.getAttribute('aria-valuetext');
  if (!highest) throw new Error('Missing effort name');
  await expect(trigger).toHaveText(highest);
  await slider.press('Home');
  await expect(trigger).toHaveText('Off');
  await expect(slider).toBeFocused();
  await page.getByTestId('user-message').first().click();
  await expect(slider).toBeHidden();
  await trigger.click();
  await expect(slider).toHaveAttribute('aria-valuetext', 'Off');
  await slider.press('Escape');
  await expect(slider).toBeHidden();
});
