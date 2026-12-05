// T19-A04–A07: the composer against the real Core — `@` mentions from Core's fuzzy file search
// (ignore files honored, chips kept apart from the text the model reads), the `/` palette with
// fuzzy filtering, the input method guard, image and PDF attachments by drop and paste (and the
// limits), and steering, queueing, editing and deleting queued inputs, and stopping a turn.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { CDPSession, Page } from '@playwright/test';

import { withSavedClipboard } from './transcript.js';
import { expect, makeWorkspace, openFolder, test } from './sessions.js';
import {
  idle,
  lastUserBlocks,
  openSession,
  requests,
  roles,
  screenshots,
  send,
  typeInComposer,
  userTexts,
} from './t19.js';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const FIXTURES = path.join(import.meta.dirname, '..', '..', '..', 'tests', 'scenarios', 'fixtures');

const FILES = {
  '.gitignore': 'build/\n*.log\n',
  'src/main.ts': 'export {};\n',
  'src/mention/MainView.tsx': 'export {};\n',
  'build/main.js': '// built\n',
  'debug.log': 'noise\n',
  'README.md': '# Readme\n',
};

test.beforeEach(async ({ userDataDir }) => {
  // A model that accepts images (attachments go to it as image content).
  const file = path.join(userDataDir, 'pi', 'models.json');
  const models = JSON.parse(await readFile(file, 'utf8')) as {
    providers: Record<string, { models: { input: string[] }[] }>;
  };
  for (const provider of Object.values(models.providers)) {
    for (const model of provider.models) {
      model.input = ['text', 'image'];
    }
  }
  await writeFile(file, JSON.stringify(models));
});

async function cdpOf(page: Page): Promise<CDPSession> {
  return page.context().newCDPSession(page);
}

/** Starts an input method composition showing `text`. */
async function compose(cdp: CDPSession, text: string): Promise<void> {
  await cdp.send('Input.imeSetComposition', {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
}

/** A key the input method consumes (keyCode 229). */
async function processKey(cdp: CDPSession, key: string, code: string): Promise<void> {
  for (const type of ['rawKeyDown', 'keyUp'] as const) {
    await cdp.send('Input.dispatchKeyEvent', {
      type,
      key,
      code,
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
    });
  }
}

/** Drops (or pastes) files into the composer, built in the page from bytes. */
async function giveFiles(
  page: Page,
  how: 'drop' | 'paste',
  files: { name: string; type: string; base64: string }[],
): Promise<void> {
  await page.getByTestId('composer-input').evaluate(
    (target, { how: kind, files: list }) => {
      const transfer = new DataTransfer();
      for (const file of list) {
        const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
        transfer.items.add(new File([bytes], file.name, { type: file.type }));
      }
      const event =
        kind === 'drop'
          ? new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true })
          : new ClipboardEvent('paste', {
              clipboardData: transfer,
              bubbles: true,
              cancelable: true,
            });
      target.dispatchEvent(event);
    },
    { how, files },
  );
}

async function fixture(name: string): Promise<string> {
  return (await readFile(path.join(FIXTURES, name))).toString('base64');
}

test('the first prompt preserves mentions and attachments through trust and uses the selected mode', async ({
  page,
  app,
  mock,
  workspaces,
}, info) => {
  const ws = await makeWorkspace(workspaces, 'first input', FILES);
  await openFolder(page, app, ws);
  await page.getByTestId('home-mode').click();
  await page.getByTestId('menu-plan').click();
  const input = page.getByTestId('home-input');
  await input.click();
  await page.keyboard.type('Review [[piarc-scenario:t19-input]] ');
  await page.getByTestId('composer-add').click();
  await page.getByTestId('menu-mention').click();
  await page.keyboard.type('main.ts');
  await expect(page.getByTestId('mention-popup').getByRole('option').first()).toContainText(
    'main.ts',
  );
  await page.keyboard.press('Enter');
  await page.getByTestId('composer-file-input').setInputFiles(path.join(FIXTURES, 'pixel.png'));
  const pending = page.getByTestId('pending-attachment');
  await expect(pending.getByRole('img', { name: 'pixel.png' })).toBeVisible();
  await expect(pending.locator('.attachment-chip-text')).toHaveCount(0);
  const thumbnail = await pending.boundingBox();
  if (!thumbnail) throw new Error('Missing image thumbnail');
  expect(Math.abs(thumbnail.width - thumbnail.height)).toBeLessThan(1);
  await pending
    .getByRole('button', { name: /pixel.png/u })
    .first()
    .click();
  await expect(page.getByTestId('markdown-image-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.screenshot({ path: info.outputPath('first-prompt.png') });
  await page.getByTestId('home-start').click();
  await expect(page.getByTestId('trust-dialog')).toBeVisible();
  expect((await requests(mock, 't19-input')).length).toBe(0);
  await page.getByTestId('trust-accept').click();
  // The session starts on the Agent Host the trust decision restarts (as in t18-trust).
  await expect(page.getByTestId('user-message').getByTestId('mention-chip')).toHaveAttribute(
    'data-path',
    'src/main.ts',
    { timeout: 30_000 },
  );
  const sent = page.getByTestId('user-row').getByTestId('attachment-chip');
  await expect(sent.getByRole('img', { name: 'pixel.png' })).toBeVisible();
  await expect(sent.locator('.attachment-chip-text')).toHaveCount(0);
  await expect(page.getByTestId('permission-mode')).toHaveText(/Plan|计划/u);
  await expect
    .poll(async () =>
      lastUserBlocks((await requests(mock, 't19-input')).at(-1)?.body ?? {}).map(
        (block) => block.type,
      ),
    )
    .toContain('image');
  await expect
    .poll(async () => userTexts((await requests(mock, 't19-input')).at(-1)?.body ?? {}).join(' '))
    .toContain('@src/main.ts');
  await page.getByTestId('new-session').click();
  await expect(page.getByTestId('home-workspace')).toHaveAttribute('value', ws);
  await expect(page.getByTestId('home-input')).toHaveText('');
  await expect(page.getByTestId('pending-attachment')).toHaveCount(0);
});

test('@ mentions come from Core, honor ignore files and stay apart from the sent text', async ({
  app,
  page,
  mock,
  workspaces,
}, testInfo) => {
  await openSession(app, page, workspaces, 'mention 提及', 't19-input', 'Hello', FILES);
  await idle(page);
  await typeInComposer(page, 'Compare @main');
  const popup = page.getByTestId('mention-popup');
  await expect(popup.getByRole('option').first()).toContainText('main.ts');
  const shown = await popup.locator('.mention-path').allTextContents();
  expect(shown).toContain('src/main.ts');
  expect(shown).not.toContain('build/main.js');
  await page.screenshot({ path: testInfo.outputPath('mention-popup.png') });
  // Fuzzy: the letters in order, across the path.
  await page.keyboard.type('Vi');
  await expect(popup.locator('.mention-path')).toHaveText(['src/mention/MainView.tsx']);
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="composer-input"] .mention-chip')).toHaveText(
    '@MainView.tsx',
  );
  await page.keyboard.type('and the readme');
  await page.keyboard.press('Enter');
  await idle(page);

  // Display: the chip; data: the path; sent text: `@path` in place.
  const message = page.getByTestId('user-message').nth(1);
  const chip = message.getByTestId('mention-chip');
  await expect(chip).toHaveText('@MainView.tsx');
  await expect(chip).toHaveAttribute('data-path', 'src/mention/MainView.tsx');
  // The composer can look idle before the new turn starts (R4): wait for the request itself.
  await expect
    .poll(async () => {
      const sent = await requests(mock, 't19-input');
      return userTexts(sent.at(-1)?.body ?? {}).at(-1);
    })
    .toBe('Compare @src/mention/MainView.tsx and the readme');
  await screenshots(page, testInfo, 'mention-sent');
});

test('the / palette lists Core’s commands; an input method composition triggers nothing', async ({
  app,
  page,
  workspaces,
}, testInfo) => {
  await openSession(app, page, workspaces, 'palette 面板', 't19-chat', 'Hello');
  await idle(page);
  // The CDP session owns the simulated keyboard and IME. A developer can keep typing
  // in another application without the macOS input source editing this same test window.
  const cdp = await cdpOf(page);
  if (process.platform === 'darwin') {
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await app.evaluate(({ app: electron }) => {
      electron.hide();
    });
  }

  await typeInComposer(page, '/');
  const palette = page.getByTestId('command-popup');
  // Keep the exact order of Core's built-in commands, including the goal controls.
  await expect(palette.getByRole('option')).toHaveCount(17);
  await expect(palette.locator('[data-command]')).toHaveText([
    /\/btw/u,
    /\/goal/u,
    /\/compact/u,
    /\/subtask/u,
    /\/clear/u,
    /\/model/u,
    /\/rewind/u,
    /\/context/u,
    /\/output-style/u,
    /\/memory/u,
    /\/help/u,
    /\/skill-creator/u,
    /\/skill-installer/u,
    /\/piarc-word/u,
    /\/piarc-sheets/u,
    /\/piarc-slides/u,
    /\/piarc-pdf/u,
  ]);
  await page.keyboard.press('ArrowUp');
  const lastOption = palette.getByRole('option').last();
  await expect(lastOption).toHaveAttribute('aria-selected', 'true');
  await expect(lastOption).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('command-palette.png') });
  await page.keyboard.type('hl');
  await expect(palette.locator('[data-command]')).toHaveText([
    /\/help/u,
    /\/skill-installer/u,
    /\/piarc-sheets/u,
    /\/piarc-word/u,
    /\/skill-creator/u,
  ]);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('help-commands')).toBeVisible();
  await page.keyboard.press('Escape');

  // The help dialog restores focus when it closes. Begin the IME sequence in the empty editor.
  await expect(page.getByTestId('help-commands')).toBeHidden();
  const input = page.getByTestId('composer-input');
  await expect(input).toHaveText('');
  await input.click();
  await expect(input).toBeFocused();
  const before = await page.getByTestId('user-message').count();
  await compose(cdp, '/');
  await expect(input).toHaveText('/');
  await processKey(cdp, '/', 'Slash');
  await compose(cdp, '/@');
  await expect(input).toHaveText('/@');
  await processKey(cdp, '@', 'Digit2');
  await processKey(cdp, 'Enter', 'Enter');
  await processKey(cdp, 'Escape', 'Escape');
  await expect(palette).toHaveCount(0);
  await expect(page.getByTestId('mention-popup')).toHaveCount(0);
  await cdp.send('Input.insertText', { text: '你好' });
  await expect(page.getByTestId('composer-input')).toHaveText('你好');
  expect(await page.getByTestId('user-message').count()).toBe(before);
  // After the composition, Enter sends.
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('user-message')).toHaveCount(before + 1);
});

test('images and PDFs by drop and paste reach the model; refused files say why', async ({
  app,
  page,
  mock,
  workspaces,
}, testInfo) => {
  const { id } = await openSession(app, page, workspaces, 'attach 附件', 't19-input', 'Hello');
  await idle(page);
  const png = await fixture('pixel.png');
  const pdf = await fixture('report.pdf');
  await giveFiles(page, 'drop', [{ name: 'pixel 像素.png', type: 'image/png', base64: png }]);
  await page.getByTestId('composer-input').click();
  await giveFiles(page, 'paste', [{ name: 'report.pdf', type: 'application/pdf', base64: pdf }]);
  await expect(page.getByTestId('pending-attachment')).toHaveCount(2);
  await expect(page.getByTestId('pending-attachment').locator('img')).toHaveJSProperty(
    'naturalWidth',
    1,
  );
  // Not accepted: another type, and an image over Core's limit.
  const big = Buffer.alloc(6 * 1024 * 1024, 1).toString('base64');
  await giveFiles(page, 'drop', [
    { name: 'archive.zip', type: 'application/zip', base64: Buffer.from('x').toString('base64') },
    { name: 'huge.png', type: 'image/png', base64: big },
  ]);
  const problems = page.getByTestId('composer-problems');
  await expect(problems).toContainText('archive.zip cannot be attached');
  await expect(problems).toContainText('huge.png is too large');
  await expect(page.getByTestId('pending-attachment')).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('attachments-pending.png') });
  await send(page, 'What is in these?');
  await idle(page);

  const chips = page.getByTestId('user-row').nth(1).getByTestId('attachment-chip');
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute('data-kind', 'image');
  await expect(chips.nth(0).locator('img')).toHaveJSProperty('naturalWidth', 1);
  await expect(chips.nth(1)).toContainText('PDF report.pdf, 12 pages');
  const sent = await requests(mock, 't19-input');
  const blocks = lastUserBlocks(sent.at(-1)?.body ?? {});
  const image = blocks.find((block) => block.type === 'image') as
    { source?: { media_type?: string; data?: string } } | undefined;
  expect(image?.source?.media_type).toBe('image/png');
  expect(image?.source?.data).toBe(png);
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => String(block.text))
    .join('\n');
  expect(text.startsWith('What is in these?')).toBe(true);
  expect(text).toContain('<attachment name="report.pdf" type="application/pdf" pages="12"');
  expect(text).toContain('Report page 12');
  await screenshots(page, testInfo, 'attachments-sent');
  await page.reload();
  await page.locator(`[data-testid="session-row"][data-session-id="${id}"]`).click();
  await expect(chips.nth(0).locator('img')).toHaveJSProperty('naturalWidth', 1);
});

test('running: Enter steers, Mod+Enter queues (edit, delete), Esc stops', async ({
  app,
  page,
  mock,
  workspaces,
}, testInfo) => {
  test.setTimeout(90_000);
  await openSession(app, page, workspaces, 'steer 插话', 't19-steer', 'Wait for the signal');
  const composer = page.getByTestId('composer');
  await expect(composer).toHaveAttribute('data-running', 'true', { timeout: 20_000 });
  await expect(page.getByTestId('bash-card')).toBeVisible();
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  // Enter while running: a steering message for this turn.
  await send(page, 'Also mention the steer');
  // Mod+Enter: queued for after the turn; edited, then a second one deleted.
  await typeInComposer(page, 'Then follow up');
  await page.keyboard.press(`${MOD}+Enter`);
  await typeInComposer(page, 'Never mind');
  await page.keyboard.press(`${MOD}+Enter`);
  const queued = page.getByTestId('queue-item').filter({ hasText: 'Then follow up' });
  await expect(queued).toHaveAttribute('data-kind', 'followUp');
  await page.screenshot({ path: testInfo.outputPath('queue.png') });
  await queued.getByTestId('queue-edit').click();
  await page.getByTestId('queue-editor').fill('Then follow up, edited');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('queue-item').filter({ hasText: 'edited' })).toHaveCount(1);
  await page
    .getByTestId('queue-item')
    .filter({ hasText: 'Never mind' })
    .getByTestId('queue-delete')
    .click();
  await expect(page.getByTestId('queue-item').filter({ hasText: 'Never mind' })).toHaveCount(0);
  await idle(page, 40_000);
  await expect(
    page.getByTestId('agent-message').filter({ hasText: 'queued follow-up' }),
  ).toHaveCount(1, {
    timeout: 20_000,
  });
  const sent = await requests(mock, 't19-steer');
  // The steer reached the model in the running turn (after the command's result) …
  // Pi sends the tool result and the steer as adjacent user messages (ADR-0026).
  expect(sent.map(roles)).toEqual([
    ['user'],
    ['user', 'assistant', 'user', 'user'],
    ['user', 'assistant', 'user', 'user', 'assistant', 'user'],
  ]);
  expect(userTexts(sent[1]?.body ?? {})).toContain('Also mention the steer');
  // … and the follow-up started the next turn, as edited; the deleted one never went out.
  expect(userTexts(sent[2]?.body ?? {}).at(-1)).toBe('Then follow up, edited');
  expect(sent.flatMap((request) => userTexts(request.body))).not.toContain('Never mind');
});

test('running: a queued follow-up sent now steers the running turn', async ({
  app,
  page,
  mock,
  workspaces,
}, testInfo) => {
  test.setTimeout(90_000);
  await openSession(app, page, workspaces, 'send now 立即', 't19-steer', 'Wait for the signal');
  const composer = page.getByTestId('composer');
  await expect(composer).toHaveAttribute('data-running', 'true', { timeout: 20_000 });
  // The command waits for approval: the turn runs, and the follow-up waits for its end.
  await expect(page.getByTestId('bash-card')).toBeVisible();
  await typeInComposer(page, 'Then follow up');
  await page.keyboard.press(`${MOD}+Enter`);
  const queued = page.getByTestId('queue-item').filter({ hasText: 'Then follow up' });
  await expect(queued).toHaveAttribute('data-kind', 'followUp');
  await queued.hover();
  await page.screenshot({ path: testInfo.outputPath('send-now.png') });
  await queued.getByTestId('queue-send-now').click();
  // It left the follow-ups and now goes in after the current step, like Enter would have.
  await expect(queued).toHaveAttribute('data-kind', 'steer');
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await idle(page, 40_000);
  const sent = await requests(mock, 't19-steer');
  // The model hears it in the same turn, beside the command's result; no turn of its own.
  expect(sent).toHaveLength(2);
  expect(userTexts(sent[1]?.body ?? {})).toContain('Then follow up');
});

test('Esc stops the running turn', async ({ app, page, workspaces }) => {
  await openSession(app, page, workspaces, 'stop 停止', 't19-stop', 'Write a long answer');
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true', {
    timeout: 20_000,
  });
  await page.getByTestId('composer-input').click();
  await page.keyboard.press('Escape');
  await idle(page);
  await expect(page.getByTestId('agent-message').first()).toHaveClass(/is-interrupted/u);
});

test('sent image actions open a read-only tab, attach to the draft, copy pixels, reveal and save the original', async ({
  app,
  page,
  workspaces,
  userDataDir,
}, info) => {
  const { id } = await openSession(app, page, workspaces, 'sent media', 't19-input', 'First');
  await idle(page);
  const original = await readFile(path.join(FIXTURES, 'pixel.png'));
  await page.getByTestId('composer-file-input').setInputFiles(path.join(FIXTURES, 'pixel.png'));
  await send(page, 'Here is the image');
  await idle(page);
  const chip = page.getByTestId('user-row').getByTestId('attachment-chip').last();
  const open = async () => {
    await chip.locator('img').click({ button: 'right' });
    await expect(page.getByTestId('menu-image-tab')).toBeVisible();
  };
  await expect(chip.locator('img')).toHaveAttribute('src', /^piarc-document:\/\/session-images\//u);
  await chip.locator('button').focus();
  await expect(chip.locator('button')).toBeFocused();
  await chip.locator('button').press('Shift+F10');
  const menu = page.getByRole('menu', { name: 'pixel.png' });
  await expect(menu.getByRole('menuitem')).toHaveCount(5);
  await expect(menu).toHaveCSS('border-radius', '18px');
  await expect(menu).toHaveCSS('box-shadow', 'none');
  await expect(menu).toHaveCSS('border-top-width', '1px');
  await page.screenshot({ path: info.outputPath('sent-image-menu.png') });
  await page.keyboard.press('Escape');
  await expect(chip.locator('button')).toBeFocused();
  await page.getByTestId('composer-input').fill('Keep this draft');
  await open();
  await page.getByTestId('menu-image-attach').click();
  await expect(page.getByTestId('pending-attachment').locator('img')).toHaveAttribute(
    'alt',
    'pixel.png',
  );
  await expect(page.getByTestId('composer-input')).toHaveText('Keep this draft');
  await expect(page.getByTestId('user-message')).toHaveCount(2);
  await withSavedClipboard(app, async () => {
    await app.evaluate(({ clipboard }) => {
      clipboard.clear();
    });
    await open();
    await page.getByTestId('menu-image-copy').click();
    await expect
      .poll(() =>
        app.evaluate(async ({ clipboard }) => {
          const image = (await clipboard.read()).find((item) => item.types.includes('image/png'));
          if (!image) return null;
          const view = new DataView(await (await image.getType('image/png')).arrayBuffer());
          return { width: view.getUint32(16), height: view.getUint32(20) };
        }),
      )
      .toEqual({ width: 1, height: 1 });
  });
  const target = path.join(userDataDir, 'saved copy.png');
  await app.evaluate(({ dialog, shell }, dest) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: dest });
    shell.showItemInFolder = (file: string) => {
      (globalThis as { __revealedAttachment?: string }).__revealedAttachment = file;
    };
  }, target);
  await open();
  await page.getByTestId('menu-image-reveal').click();
  const blob = createHash('sha256').update(original).digest('hex') + '.png';
  await expect
    .poll(() =>
      app.evaluate(() => (globalThis as { __revealedAttachment?: string }).__revealedAttachment),
    )
    .toBe(path.join(userDataDir, 'sessions', id, 'attachments', blob));
  await open();
  await page.getByTestId('menu-image-save').click();
  await expect
    .poll(() =>
      readFile(target).then(
        (bytes) => bytes.equals(original),
        () => false,
      ),
    )
    .toBe(true);
  const url = await chip.locator('img').getAttribute('src');
  expect(
    await page.evaluate(async (grant) => {
      try {
        await window.piarc.sessionAttachmentAction(
          'another-session',
          grant ?? '',
          'read',
          'pixel.png',
        );
        return true;
      } catch {
        return false;
      }
    }, url),
  ).toBe(false);
  await open();
  await page.getByTestId('menu-image-tab').click();
  const tab = page.getByRole('tab', { name: 'pixel.png', exact: true });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('file-attachment-view').locator('img')).toHaveJSProperty(
    'naturalWidth',
    1,
  );
  await tab.press('Delete');
  await expect(tab).toHaveCount(0);
});
