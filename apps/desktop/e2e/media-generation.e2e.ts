import { test as mcpTest } from './sessions.js';
// Full Core, Agent Host, provider and UI acceptance with original binary fixtures.
import AxeBuilder from '@axe-core/playwright';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page, ElectronApplication } from '@playwright/test';
import { desktopDir } from './app.js';
import { expect, makeWorkspace, openFolder, relaunch, row, startSession } from './sessions.js';
import {
  mediaTest as test,
  formats,
  configureAccount,
  type Kind,
} from './media-generation-fixture.js';

async function withinReadingColumn(page: Page, phase: string) {
  const stage = page.locator('.media-generation .media-stage').first();
  const reply = page.locator('.row-agent .md').last();
  await expect(reply).toBeVisible();
  const [media, text, composer] = await Promise.all([
    stage.boundingBox(),
    reply.boundingBox(),
    page.getByTestId('composer').boundingBox(),
  ]);
  if (!media || !text || !composer) throw new Error('Missing column measurements');
  const geometry = {
    phase,
    height: media.height,
    width: media.width,
    mediaLeft: media.x,
    mediaRight: media.x + media.width,
    textLeft: text.x,
    textRight: text.x + text.width,
    composerLeft: composer.x,
    composerRight: composer.x + composer.width,
  };
  expect(media.x, JSON.stringify(geometry)).toBeGreaterThanOrEqual(
    Math.max(text.x, composer.x) - 1,
  );
  expect(media.x + media.width, JSON.stringify(geometry)).toBeLessThanOrEqual(
    Math.min(text.x + text.width, composer.x + composer.width) + 1,
  );
  expect(media.width, JSON.stringify(geometry)).toBeLessThan(text.width);
  expect(media.x, JSON.stringify(geometry)).toBeCloseTo(text.x, 0);
  return geometry;
}
for (const kind of ['image', 'video', 'speech'] as const) {
  test.describe(kind, () => {
    test.use({ kind });
    test('THR-04 authorized generation reaches a decoded inline original and survives reload', async ({
      page,
      app,
      workspaces,
      feed,
      userDataDir,
      appForm,
      appEnv,
    }) => {
      test.setTimeout(100000);
      await page.evaluate(() => window.piarc.setPreference({ key: 'language', value: 'en' }));
      const f = formats[kind];
      await openFolder(page, app, await makeWorkspace(workspaces, 'media-' + kind, {}));
      await configureAccount(page);
      const id = await startSession(
        page,
        kind === 'image'
          ? '画一只可爱的猫咪。'
          : kind === 'video'
            ? '生成一段五秒的猫咪视频。'
            : '为猫咪的视频朗读这段旁白。',
        null,
      );
      const approval = page.getByTestId('approval-card');
      await expect(approval).toContainText('Runway');
      expect(feed.submitted).toHaveLength(0);
      await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
      await approval.getByRole('button', { name: /^Allow(?: once)?$/i }).click();
      const card = page.getByTestId('media-generation');
      await expect.poll(() => feed.submitted.length).toBe(1);
      expect(feed.body).toMatchObject({ model: f.model, promptText: 'A kitten in the sun.' });
      if (kind === 'speech')
        expect(feed.body).toMatchObject({ voice: { type: 'runway-preset', presetId: 'Maya' } });
      await expect(card.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40', {
        timeout: 20000,
      });
      const dir = path.resolve(desktopDir, '../../tmp/evidence/native-media-audit/desktop');
      await mkdir(dir, { recursive: true });
      await card.screenshot({ path: path.join(dir, kind + '-generating.png') });
      const before = await withinReadingColumn(page, 'generating');
      if (kind === 'video') {
        const perf = await card.evaluate(async (el) => {
          const canvas = el.querySelector('canvas');
          if (!canvas) throw new Error('No real loader');
          const start = performance.now();
          let frames = 0;
          const first = canvas.toDataURL();
          await new Promise<void>((resolve) => {
            const tick = () => {
              frames++;
              if (performance.now() - start >= 1000) resolve();
              else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
          return {
            displayFrames: frames,
            elapsedMs: performance.now() - start,
            pixelsChanged: first !== canvas.toDataURL(),
            stageWidth: canvas.clientWidth,
          };
        });
        expect(perf.pixelsChanged).toBe(true);
        await writeFile(path.join(dir, 'loader-observation.json'), JSON.stringify(perf, null, 2));
        const audit = await new AxeBuilder({ page })
          .setLegacyMode(true)
          .include('.media-generation')
          .analyze();
        expect(audit.violations.map((v) => v.id)).toEqual([]);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const steady = await card.locator('canvas').evaluate(async (el) => {
          await new Promise((r) => requestAnimationFrame(r));
          if (!(el instanceof HTMLCanvasElement)) throw new Error('Missing loader canvas');
          const image = el.toDataURL();
          await new Promise((r) => setTimeout(r, 200));
          return image === el.toDataURL();
        });
        expect(steady).toBe(true);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
      }
      await page.screenshot({ path: path.join(dir, kind + '-generating-window.png') });
      if (kind === 'video') {
        await app.close();
        const restarted = await relaunch(appForm, userDataDir, appEnv);
        app = restarted.app;
        page = restarted.page;
        try {
          await row(page, id).getByTestId('session-title').click();
          await expect(page.getByTestId('media-generation')).toHaveAttribute(
            'data-phase',
            'generating',
            { timeout: 20000 },
          );
          feed.release();
          await expect(page.getByTestId('media-generation')).toHaveAttribute(
            'data-phase',
            'completed',
            { timeout: 25000 },
          );
          const after = await checkOriginal(page, kind, dir);
          expect(after.mediaLeft).toEqual(before.mediaLeft);
          expect(after.mediaRight).toEqual(before.mediaRight);
          expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
          await checkSavedOriginal(page, app, workspaces, f.file);
          await page.getByTestId('media-generation').locator('.reply-screen').click();
          await expect(page.getByTestId('media-generation').getByRole('dialog')).toBeVisible();
          await page.keyboard.press('Escape');
          await page.getByTestId('media-generation').locator('input[type=range]').last().focus();
          await page.keyboard.press('ArrowRight');
          await page.evaluate(() =>
            window.piarc.setPreference({ key: 'appearance.theme', value: 'dark' }),
          );
          await page.emulateMedia({ reducedMotion: 'reduce' });
          await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()
              .find((w) => !w.isDestroyed())
              ?.setContentSize(960, 720),
          );
          await withinReadingColumn(page, 'narrow-dark');
          await page.screenshot({ path: path.join(dir, 'video-narrow-dark.png') });
          expect(feed.submitted).toHaveLength(1);
          expect(feed.polled.every((p) => p === '/v1/tasks/task-one')).toBe(true);
        } finally {
          await app.close();
        }
        return;
      }
      feed.release();
      await expect(card).toHaveAttribute('data-phase', 'completed', { timeout: 25000 });
      const after = await checkOriginal(page, kind, dir);
      await checkSavedOriginal(page, app, workspaces, f.file);
      expect(after.mediaLeft).toEqual(before.mediaLeft);
      expect(after.mediaRight).toEqual(before.mediaRight);
      expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
      const expected = await readFile(
        path.resolve(desktopDir, '../../tests/scenarios/fixtures/media', f.file),
      );
      const hash = createHash('sha256').update(expected).digest('hex');
      expect(await readFile(path.join(userDataDir, 'sessions', id, 'media', hash))).toEqual(
        expected,
      );
      await page.reload();
      await row(page, id).getByTestId('session-title').click();
      await expect(card).toHaveAttribute('data-phase', 'completed', { timeout: 15000 });
      expect(feed.submitted).toHaveLength(1);
      expect(feed.polled.length).toBeGreaterThanOrEqual(2);
    });
  });
}

async function checkOriginal(page: Page, kind: Kind, dir: string) {
  const card = page.getByTestId('media-generation');
  const media = card
    .locator(kind === 'image' ? '.media-picture img' : kind === 'speech' ? 'audio' : 'video')
    .first();
  if (kind === 'image')
    await expect
      .poll(() => media.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(112);
  else {
    await card.locator('.reply-play').click();
    await expect
      .poll(() => media.evaluate((el) => (el as HTMLMediaElement).currentTime))
      .toBeGreaterThan(0);
    if (kind === 'video')
      await expect
        .poll(() => media.evaluate((el) => (el as HTMLVideoElement).videoWidth))
        .toBe(128);
  }
  if (kind === 'image') {
    const expand = card.getByRole('button', { name: 'Enlarge Generated image' });
    await expand.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(expand).toBeFocused();
  }
  const after = await withinReadingColumn(page, 'completed');
  await writeFile(path.join(dir, kind + '-geometry.json'), JSON.stringify(after, null, 2));
  expect(
    (
      await new AxeBuilder({ page }).setLegacyMode(true).include('.media-generation').analyze()
    ).violations.map((v) => v.id),
  ).toEqual([]);

  await page.screenshot({ path: path.join(dir, kind + '-completed-window.png') });
  await card.screenshot({ path: path.join(dir, kind + '-completed.png') });

  return after;
}

async function checkSavedOriginal(
  page: Page,
  app: ElectronApplication,
  workspaces: string,
  fixture: string,
) {
  const out = path.join(workspaces, 'export-' + fixture);
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: file });
  }, out);
  await page
    .getByTestId('media-generation')
    .getByRole('button', { name: 'Save original', exact: true })
    .last()
    .click();
  const expected = await readFile(
    path.resolve(desktopDir, '../../tests/scenarios/fixtures/media', fixture),
  );
  await expect
    .poll(async () =>
      readFile(out).then(
        (b) => b.equals(expected),
        () => false,
      ),
    )
    .toBe(true);
  const exports = path.resolve(desktopDir, '../../tmp/evidence/native-media-audit/outputs');
  await mkdir(exports, { recursive: true });
  await writeFile(path.join(exports, fixture), await readFile(out));
}

test.describe('multi-turn media editing', () => {
  test.use({ conversationWire: 'openai' });
  test('a text-only OpenAI-compatible main model edits images, animates the original and edits the resulting video', async ({
    page,
    app,
    workspaces,
    feed,
    userDataDir,
  }) => {
    test.setTimeout(120000);
    await page.evaluate(() => window.piarc.setPreference({ key: 'language', value: 'en' }));
    const workspace = await makeWorkspace(workspaces, 'media-lineage', {
      'install-media.mjs':
        "import {copyFile,mkdir} from 'node:fs/promises';import {constants} from 'node:fs';await mkdir('assets',{recursive:true});await copyFile(process.argv[2],'assets/clip.mp4',constants.COPYFILE_EXCL);",
    });
    await openFolder(page, app, workspace);
    await configureAccount(page);
    feed.release();
    const session = await startSession(page, 'Create a kitten image.', null);
    const messages = [
      '',
      'Edit the image with a blue background.',
      'Animate that edited image.',
      'Make the video warmer.',
    ];
    for (const [i, instruction] of messages.entries()) {
      if (i >= 2) feed.hold();
      if (i === 1 || i === 3) {
        const original = page.getByTestId('media-generation').last();
        await original.getByRole('button', { name: 'Edit', exact: true }).click();
        await original.getByRole('textbox', { name: 'Edit', exact: true }).fill(instruction);
        await original.getByRole('button', { name: 'Send edit', exact: true }).click();
      } else if (instruction) await sendFollowup(page, instruction);
      const approval = page.getByTestId('approval-card');
      await expect(approval).toContainText('Runway');
      await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
      await approval.getByRole('button', { name: 'Allow once', exact: true }).click();
      await expect.poll(() => feed.submitted.length).toBe(i + 1);
      const card = page.getByTestId('media-generation').last();
      if (i >= 2) {
        await expect(card).toHaveAttribute('data-phase', 'generating', { timeout: 20000 });
        const bounds = await card.locator('.media-stage').boundingBox();
        if (!bounds) throw new Error('Missing portrait media frame');
        expect(bounds.width).toBeLessThanOrEqual(193);
        expect(bounds.width / bounds.height).toBeCloseTo(9 / 16, 2);
        feed.release();
      }
      await expect(card).toHaveAttribute('data-phase', 'completed', { timeout: 25000 });
    }
    const png = await readFile(
      path.resolve(desktopDir, '../../tests/scenarios/fixtures/media/gradient.png'),
    );
    const video = await readFile(
      path.resolve(desktopDir, '../../tests/scenarios/fixtures/media/portrait.mp4'),
    );
    expect(feed.submitted).toEqual([
      '/v1/text_to_image',
      '/v1/text_to_image',
      '/v1/image_to_video',
      '/v1/video_to_video',
    ]);
    expect(feed.bodies[1]).toMatchObject({
      referenceImages: [{ uri: 'data:image/png;base64,' + png.toString('base64') }],
    });
    expect(feed.bodies[2]).toMatchObject({
      promptImage: 'data:image/png;base64,' + png.toString('base64'),
    });
    expect(feed.bodies[3]).toMatchObject({
      model: 'aleph2',
      videoUri: 'data:video/mp4;base64,' + video.toString('base64'),
    });
    await sendFollowup(page, 'Prepare the edited video for the project.');
    const card = page.getByTestId('approval-card');
    await card.getByRole('button', { name: 'Allow once', exact: true }).click();
    const hash = createHash('sha256').update(video).digest('hex');
    await expect
      .poll(() =>
        readFile(
          path.join(userDataDir, 'sessions', session, 'tmp', 'generated-' + hash + '.mp4'),
        ).then(
          (b) => b.equals(video),
          () => false,
        ),
      )
      .toBe(true);
    const install = page.getByTestId('approval-card');
    await expect(install).toContainText('install-media.mjs');
    await install.getByRole('button', { name: 'Allow once', exact: true }).click();
    await expect
      .poll(() =>
        readFile(path.join(workspace, 'assets', 'clip.mp4')).then(
          (b) => b.equals(video),
          () => false,
        ),
      )
      .toBe(true);
    await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'false');
    const branch = await page.evaluate(async (sessionId) => {
      const history = JSON.parse(await window.piarc.transcriptWindow(sessionId, null, 100)) as {
        items: { turnId?: string; item: { itemId: string } }[];
      };
      const first = history.items.find((v) => v.item.itemId === 'image-original')?.turnId;
      const cut = history.items.find((v) => v.item.itemId === 'video-edit')?.turnId;
      if (!first || !cut) throw new Error('Missing lineage turns');
      const fork = JSON.parse(await window.piarc.forkSession(sessionId, cut)) as {
        sessionId: string;
      };
      const read = (id: string, turn: string, call: string) =>
        window.piarc
          .mediaAdmin({ op: 'detail', sessionId: id, turn, call })
          .then((v) => JSON.parse(v) as { phase?: string; artifact?: { hash: string } } | null);
      const inherited = await read(fork.sessionId, first, 'image-original');
      const excluded = await read(fork.sessionId, cut, 'video-edit');
      await window.piarc.rewind(sessionId, { turnId: cut, scope: 'conversation' });
      return {
        inherited,
        excluded,
        afterRewind: await read(sessionId, cut, 'video-edit'),
        retained: await read(sessionId, first, 'image-original'),
      };
    }, session);
    expect(branch.inherited?.artifact?.hash).toBe(createHash('sha256').update(png).digest('hex'));
    expect(branch.excluded).toBeNull();
    expect(branch.afterRewind).toBeNull();
    expect(branch.retained?.phase).toBe('completed');
    expect(feed.submitted.length).toBe(4);
  });
});
async function sendFollowup(page: Page, text: string) {
  const editor = page.locator('.conversation .composer-editor[contenteditable=true]');
  await editor.fill(text);
  await editor.press('Enter');
}

for (const fault of [
  'decline',
  'unauthorized',
  'rateLimit',
  'ambiguous',
  'retryDownload',
  'cancel',
] as const) {
  test('media response and billing boundary ' + fault, async ({ app, page, workspaces, feed }) => {
    test.setTimeout(65000);
    await page.evaluate(() => window.piarc.setPreference({ key: 'language', value: 'en' }));
    await openFolder(page, app, await makeWorkspace(workspaces, 'media-fault', {}));
    await configureAccount(page);
    if (fault === 'unauthorized') feed.rejectSubmission(403);
    if (fault === 'rateLimit') feed.rejectSubmission(429);
    if (fault === 'ambiguous') feed.rejectSubmission(-1);
    if (fault === 'retryDownload') {
      feed.rejectDownload(true);
      feed.release();
    }
    if (fault === 'cancel') feed.setProgress(undefined);
    await startSession(page, 'Generate an image.', null);
    const approval = page.getByTestId('approval-card');
    await expect(approval).toContainText('Runway');
    if (fault === 'decline') {
      await approval.getByRole('button', { name: 'Decline', exact: true }).click();
      await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'false');
      expect(feed.submitted).toHaveLength(0);
      return;
    }
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
    await approval.getByRole('button', { name: 'Allow once', exact: true }).click();
    const card = page.getByTestId('media-generation');
    if (fault === 'retryDownload') {
      await expect(card).toHaveAttribute('data-phase', 'downloadFailed', { timeout: 15000 });
      feed.rejectDownload(false);
      await card.getByRole('button', { name: 'Retrieve existing task' }).click();
      await expect(card).toHaveAttribute('data-phase', 'completed', { timeout: 15000 });
      await expect
        .poll(() =>
          card
            .locator('img')
            .first()
            .evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBe(112);
    } else if (fault === 'cancel') {
      await expect(card).toHaveAttribute('data-phase', 'generating', { timeout: 15000 });
      expect(await card.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
      await card.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(card).toHaveAttribute('data-phase', 'cancelled', { timeout: 15000 });
      await expect(card.locator('img')).toHaveCount(0);
    } else {
      await expect(card).toHaveAttribute(
        'data-phase',
        fault === 'ambiguous' ? 'submissionUnknown' : 'failed',
      );
      await expect(card).toContainText(
        fault === 'unauthorized'
          ? 'authorization'
          : fault === 'rateLimit'
            ? 'rate limit'
            : 'unconfirmed',
      );
    }
    expect(feed.submitted).toHaveLength(1);
  });
}

mcpTest(
  'MCP media originals appear inside the conversation and survive reopening',
  async ({ app, page, workspaces }) => {
    mcpTest.setTimeout(65000);
    await page.evaluate(() => window.piarc.setPreference({ key: 'language', value: 'en' }));
    const server = path.resolve(desktopDir, '../../packages/testkit/src/mcp-echo-server.ts');
    const workspace = await makeWorkspace(workspaces, 'mcp-media', {
      '.mcp.json': JSON.stringify({
        mcpServers: {
          media: { command: 'node', args: [server, 'media'], env: { MCP_ECHO_MEDIA: '1' } },
        },
      }),
    });
    for (const name of ['gradient.png', 'motion.mp4']) {
      await writeFile(
        path.join(workspace, name),
        await readFile(path.resolve(desktopDir, '../../tests/scenarios/fixtures/media', name)),
      );
    }
    await openFolder(page, app, workspace);
    const id = await startSession(
      page,
      'Show the media returned by the test MCP service.',
      'native-media-mcp',
    );
    await page
      .getByTestId('approval-card')
      .getByRole('button', { name: 'Allow once', exact: true })
      .click();
    const originals = page.getByTestId('media-generation');
    await expect(originals).toHaveCount(2);
    await expect
      .poll(() =>
        originals
          .locator('img')
          .first()
          .evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBe(112);
    await expect
      .poll(() => originals.locator('video').evaluate((el) => (el as HTMLVideoElement).videoWidth))
      .toBe(128);
    await page.reload();
    await row(page, id).getByTestId('session-title').click();
    await expect(originals).toHaveCount(2);
    await expect
      .poll(() => originals.locator('video').evaluate((el) => (el as HTMLVideoElement).videoWidth))
      .toBe(128);
  },
);
