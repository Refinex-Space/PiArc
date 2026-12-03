// T29-A09 with the real Core, Agent Host and mock provider: the transcript's three views. Normal
// shows the tool calls as a collapsed summary and no thinking; thinking adds the collapsed
// thinking block; detailed expands everything and shows the system reminder the model received
// (the subdirectory's memory file after the Read). Screenshots of the three views go to
// tmp/evidence/T29/ with PIARC_EVIDENCE_TASK=T29.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Page } from '@playwright/test';

import { expect, relaunch, row, test } from './sessions.js';
import { closeSettings, openSettings } from './settings-panel.js';
import { idle, openSession } from './t19.js';

const EVIDENCE = path.join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'tmp',
  'evidence',
  process.env.PIARC_EVIDENCE_TASK ?? 'L4',
);

async function shoot(page: Page, name: string): Promise<void> {
  await mkdir(EVIDENCE, { recursive: true });
  await page.getByTestId('conversation').screenshot({ path: path.join(EVIDENCE, `${name}.png`) });
}

async function choose(page: Page, detail: 'normal' | 'thinking' | 'detailed'): Promise<void> {
  await page.getByTestId('session-view-options').click();
  await page
    .getByTestId('detail-switch')
    .locator('label')
    .filter({ has: page.getByTestId(`detail-${detail}`) })
    .click();
  await expect(page.getByTestId(`detail-${detail}`)).toBeChecked();
  await page.keyboard.press('Escape');
}

test('normal, thinking and detailed views of one turn', async ({
  page,
  app,
  workspaces,
  userDataDir,
  appForm,
}) => {
  const { id } = await openSession(
    app,
    page,
    workspaces,
    'views',
    't29-views',
    'What do the notes say?',
    {
      'sub/CLAUDE.md': 'Notes directory rule: dates are written as weekdays.',
      'sub/notes.txt': 'Release on Friday.\n',
    },
  );
  await idle(page);
  await expect(
    page.getByTestId('agent-message').getByText('The notes say the release is on Friday.'),
  ).toBeVisible();

  // A session follows Appearance until the user chooses its own view.
  await page.getByTestId('session-view-options').click();
  await expect(page.getByTestId('detail-normal')).toBeChecked();
  await page.keyboard.press('Escape');
  await openSettings(page);
  await page.getByTestId('settings-nav-appearance').click();
  await expect(page.getByTestId('conversationView-normal')).toBeChecked();
  await page.getByTestId('setting-conversationView').getByText('Thinking', { exact: true }).click();
  await expect(page.getByTestId('conversationView-thinking')).toBeChecked();
  await closeSettings(page);
  await page.getByTestId('session-view-options').click();
  await expect(page.getByTestId('detail-thinking')).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-group')).toHaveCount(1);
  await expect(page.getByTestId('tool-group-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('reminder-row')).toHaveCount(0);
  // The thinking before the read is in the read's group (ADR-0079); opened, it shows folded.
  await page.getByTestId('tool-group-toggle').click();
  await expect(page.getByTestId('thinking-block')).toHaveAttribute('data-expanded', 'false');
  await shoot(page, 'views-thinking');
  await page.getByTestId('tool-group-toggle').click();

  await choose(page, 'normal');
  await expect(page.getByTestId('thinking-block')).toHaveCount(0);
  await expect(page.getByTestId('tool-group-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('reminder-row')).toHaveCount(0);
  await shoot(page, 'views-normal');

  await choose(page, 'detailed');
  await expect(page.getByTestId('thinking-block')).toHaveAttribute('data-expanded', 'true');
  await expect(page.getByTestId('tool-group-toggle')).toHaveAttribute('aria-expanded', 'true');
  const reminder = page.getByTestId('reminder-row');
  await expect(reminder).toHaveCount(1);
  await expect(reminder).toContainText('System reminder: memory');
  await expect(reminder).toContainText('Notes directory rule: dates are written as weekdays.');
  await shoot(page, 'views-detailed');

  // Collapsing in the detailed view stays there; the other views keep their own state.
  await page.getByTestId('tool-group-toggle').click();
  await expect(page.getByTestId('tool-group-toggle')).toHaveAttribute('aria-expanded', 'false');
  await choose(page, 'thinking');
  await expect(page.getByTestId('reminder-row')).toHaveCount(0);
  await expect(page.getByTestId('tool-group-toggle')).toHaveAttribute('aria-expanded', 'false');
  await page.getByTestId('tool-group-toggle').click();
  await expect(page.getByTestId('thinking-block')).toHaveAttribute('data-expanded', 'false');

  await choose(page, 'normal');
  await app.close();
  const next = await relaunch(appForm, userDataDir);
  try {
    await row(next.page, id).getByTestId('session-title').click();
    await next.page.getByTestId('session-view-options').click();
    await expect(next.page.getByTestId('detail-thinking')).toBeChecked();
  } finally {
    await next.app.close();
  }
});

test('normal view discloses a live skill and command only on request', async ({
  app,
  page,
  workspaces,
}) => {
  const marker = 'Only inside the skill instructions.';
  const { ws } = await openSession(
    app,
    page,
    workspaces,
    'Live activity',
    't29-live-activity',
    'Check the notes.',
    {
      '.piarc/skills/inspect-notes/SKILL.md':
        '---\nname: inspect-notes\ndescription: Inspect the fixture notes.\n---\n' + marker,
      '.piarc/settings.json': JSON.stringify({ permissions: { allow: ['Bash'] } }),
    },
  );
  const group = page.getByTestId('tool-group');
  const toggle = group.getByTestId('tool-group-toggle');
  await expect(group).toHaveAttribute('data-count', '2');
  await expect(group).toHaveAttribute('data-status', 'inProgress');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('Used skill inspect-notes');
  await expect(group).not.toContainText('finish.flag');
  await expect(group).not.toContainText(marker);
  await toggle.press('Enter');
  const skill = group.getByTestId('tool-call');
  await skill.getByRole('button', { name: /inspect-notes/ }).click();
  await expect(skill).toContainText(marker);
  const cmd = group.getByTestId('bash-card');
  await expect(cmd.getByTestId('bash-output')).toHaveCount(0);
  await cmd.getByTestId('bash-output-toggle').click();
  await expect(cmd.getByTestId('bash-command')).toContainText('finish.flag');
  await writeFile(path.join(ws, 'finish.flag'), '');
  await idle(page);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(cmd.getByTestId('bash-output')).toContainText('activity-marker');
  await toggle.click();
  await expect(group.getByTestId('tool-calls')).toHaveCount(0);
  await expect(group.getByTestId('activity-records').locator(':scope > summary')).toBeVisible();
  await expect(group.getByTestId('verification-receipt').locator('summary')).toBeHidden();
});
