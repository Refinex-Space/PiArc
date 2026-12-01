// Real desktop, bundled document helper, Core, Pi host and strict mock provider.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from './sessions.js';
import { openSession, idle, requests, lastUserBlocks } from './t19.js';
import { openSettings, closeSettings } from './settings-panel.js';

const reader = path.resolve(
  import.meta.dirname,
  '../../../target/piarc-core/development',
  'piarc-document-reader-' + process.arch + (process.platform === 'win32' ? '.exe' : ''),
);

test('Word, Excel, slides and a long text file show compact filenames, send and reopen with local readable copies', async ({
  page,
  app,
  workspaces,
  mock,
}, info) => {
  const { id, ws } = await openSession(
    app,
    page,
    workspaces,
    '附件测试',
    't19-input#files',
    'Hello',
  );
  await idle(page);
  const files: string[] = [];
  for (const [name, recipe] of [
    ['report.docx', { kind: 'word', title: 'Delivery', paragraphs: ['Office attachment fixture'] }],
    ['sales.xlsx', { kind: 'workbook', sheets: [{ name: 'Revenue', rows: [['Total'], [137]] }] }],
    [
      'deck.pptx',
      { kind: 'presentation', slides: [{ title: 'Decision', points: ['Ship the release'] }] },
    ],
  ] as const) {
    const f = path.join(ws, name);
    await writeFile(path.join(ws, 'recipe.json'), JSON.stringify(recipe));
    execFileSync(reader, ['author', path.join(ws, 'recipe.json'), f]);
    files.push(f);
  }
  const textFile = path.join(ws, 'notes.md');
  await writeFile(
    textFile,
    '# Summary\n' + 'ordinary line\n'.repeat(320) + 'ONLY_IN_THE_FULL_ATTACHMENT\n',
  );
  files.push(textFile);
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('composer-add').click();
  await page.getByTestId('menu-attach').click();
  const longName = 'Architecture-and-implementation-notes-for-the-next-desktop-release.md';
  const extra = path.join(ws, longName);
  await writeFile(extra, 'Unsent draft.');
  await (await chooser).setFiles([...files, extra]);
  const pending = page.getByTestId('pending-attachment');
  await expect(pending).toHaveText([
    'report.docx',
    'sales.xlsx',
    'deck.pptx',
    'notes.md',
    longName,
  ]);
  const longLabel = pending.last().locator('.attachment-chip-name');
  await expect(longLabel).toHaveAttribute('title', longName);
  expect(await longLabel.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(
    await pending.first().evaluate((el) => el.getBoundingClientRect().height),
  ).toBeLessThanOrEqual(28);
  await pending.last().hover();
  await pending.last().getByRole('button').click();
  await expect(pending).toHaveCount(4);
  await page.screenshot({ path: info.outputPath('office-pending.png') });
  await page.getByTestId('composer-input').fill('Review the attachments');
  await page.getByTestId('composer-input').press('Enter');
  await expect.poll(async () => (await requests(mock, 't19-input#files')).length).toBe(2);
  const sent = await requests(mock, 't19-input#files');
  const wire = lastUserBlocks(sent[1]?.body ?? {})
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .join('\n');
  expect(wire).toContain('Office attachment fixture');
  expect(wire).not.toContain('ONLY_IN_THE_FULL_ATTACHMENT');
  const manifests = wire
    .split('\n')
    .filter((line) => line.startsWith('{"name"'))
    .map((line) => JSON.parse(line) as { name: string; readable: string });
  expect(manifests.map((m) => m.name)).toEqual([
    'report.docx',
    'sales.xlsx',
    'deck.pptx',
    'notes.md',
  ]);
  for (const m of manifests) {
    const filename = m.readable.startsWith('~/')
      ? path.join((await import('node:os')).homedir(), m.readable.slice(2))
      : m.readable;
    expect(filename).not.toBe(files.find((f) => path.basename(f) === m.name));
    const content = await readFile(filename, 'utf8');
    if (m.name === 'sales.xlsx') expect(content).toContain('A2\t137');
    if (m.name === 'notes.md') expect(content).toContain('ONLY_IN_THE_FULL_ATTACHMENT');
  }
  await idle(page);
  await page.reload();
  await page.locator(`[data-testid="session-row"][data-session-id="${id}"]`).click();
  const chips = page.getByTestId('user-row').last().getByTestId('attachment-chip');
  await expect(chips).toHaveCount(4);
  await expect(page.getByTestId('user-message').last()).toHaveText('Review the attachments');
  await page.screenshot({ path: info.outputPath('office-history.png') });
});

test('built-in Office skills can be disabled and enabled in Settings', async ({
  app,
  page,
  workspaces,
}, info) => {
  const { ws } = await openSession(
    app,
    page,
    workspaces,
    '内置文档技能',
    't37-chat#office',
    'Hello',
    {
      '.claude/skills/project-review/SKILL.md':
        '---\ndescription: Project review steps\ndisable-model-invocation: true\n---\nReview the selected changes.',
    },
  );
  await idle(page);
  const settings = await openSettings(page);
  await settings.getByTestId('settings-nav-skills').click();
  const row = settings.locator('[data-name="piarc-word"]');
  const toggle = row.getByRole('switch');
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  const available = () =>
    page.evaluate(async (workspace) => {
      const result = JSON.parse(await window.piarc.listCommands(workspace, null)) as {
        commands: { name: string }[];
      };
      return result.commands.some((c) => c.name === 'piarc-word');
    }, ws);
  expect(await available()).toBe(false);
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(await available()).toBe(true);
  const project = settings.locator('[data-name="project-review"]');
  const projectSwitch = project.getByRole('switch');
  await projectSwitch.click();
  await expect(projectSwitch).not.toBeChecked();
  await projectSwitch.click();
  await expect(projectSwitch).toBeChecked();
  const resolved = await page.evaluate(async (workspace) => {
    const result = JSON.parse(await window.piarc.listSkills(workspace)) as {
      skills: { name: string; modelInvocable: boolean; userInvocable: boolean }[];
    };
    return result.skills.find((s) => s.name === 'project-review');
  }, ws);
  expect(resolved).toMatchObject({ modelInvocable: false, userInvocable: true });
  await project.hover();
  await project.getByTestId('skill-more').click();
  const menu = settings.getByRole('menu');
  await expect(
    menu.getByRole('menuitem', {
      name: process.platform === 'win32' ? 'Show in File Explorer' : 'Show in Finder',
    }),
  ).toBeVisible();
  const opaqueAndClickable = await menu.evaluate((el) => {
    const swatch = document.createElement('canvas').getContext('2d');
    if (!swatch) throw new Error('Missing canvas');
    swatch.fillStyle = getComputedStyle(el).backgroundColor;
    swatch.fillRect(0, 0, 1, 1);
    return (
      swatch.getImageData(0, 0, 1, 1).data[3] === 255 &&
      [...el.querySelectorAll('[role="menuitem"]')].every((item) => {
        const r = item.getBoundingClientRect();
        return [0.15, 0.5, 0.85].every((x) =>
          item.contains(document.elementFromPoint(r.left + r.width * x, r.top + r.height / 2)),
        );
      })
    );
  });
  expect(opaqueAndClickable).toBe(true);
  await settings.screenshot({ path: info.outputPath('skill-row-menu.png') });
  await menu.getByRole('menuitem', { name: 'Details', exact: true }).click();
  await expect(settings.getByTestId('skill-detail')).toHaveAttribute('data-name', 'project-review');
  await closeSettings(page);
});
