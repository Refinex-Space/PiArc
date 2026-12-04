// Production settings, vault, gate, network and artifact projection, using a loopback service.
import { expect, makeWorkspace, openFolder, startSession, relaunch, row } from './sessions.js';
import { mediaTest as test, configureAccount } from './media-generation-fixture.js';
import { addEndpoint, settingsWindow } from './provider-settings.js';
import { closeSettings } from './settings-panel.js';

for (const kind of ['image', 'video', 'speech'] as const) {
  test.describe(kind, () => {
    test.use({ kind, sameGateway: true });
    test('THR-04 reuses the saved gateway key and binds the approved media receipt', async ({
      page,
      app,
      workspaces,
      feed,
    }) => {
      test.setTimeout(90000);
      await openFolder(page, app, await makeWorkspace(workspaces, 'media-routing-' + kind, {}));
      const settings = await settingsWindow(page);
      await addEndpoint(
        settings,
        'art-gateway',
        feed.origin,
        'openai-completions',
        'chat-model',
        'fixture-gateway-key',
      );
      const section = page.getByTestId('media-settings');
      await section.getByLabel('Generation service').selectOption('connection:art-gateway');
      await expect(section.getByLabel('Media API base URL')).toHaveValue(feed.origin);
      await section.getByLabel('Media API base URL').fill(feed.origin);
      await section.getByLabel('Images API model').fill('image-test');
      await section.getByLabel('Video API model').fill('video-test');
      await section.getByLabel('Speech API model').fill('speech-test');
      await section.getByRole('button', { name: 'Use this connection' }).click();
      await expect
        .poll(
          async () =>
            JSON.parse(
              await page.evaluate(() => window.piarc.mediaAdmin({ op: 'settings' })),
            ) as unknown,
        )
        .toMatchObject({
          hasKey: false,
          routing: {
            selection: 'connection:art-gateway',
            connections: [expect.objectContaining({ status: 'supported' })],
          },
        });
      await closeSettings(page);
      await startSession(
        page,
        kind === 'video'
          ? 'Create a five second video.'
          : kind === 'speech'
            ? 'Read this narration aloud.'
            : 'Draw a cat.',
        'native-media-' + kind,
      );
      const approval = page.getByTestId('approval-card');
      await expect(approval).toContainText('art-gateway');
      expect(feed.submitted).toHaveLength(0);
      await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
      await approval.getByRole('button', { name: /^Allow(?: once)?$/i }).click();
      const card = page.getByTestId('media-generation');
      if (kind === 'video') {
        await expect(card.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '35', {
          timeout: 25000,
        });
        feed.release();
      }
      await expect(card).toHaveAttribute('data-phase', 'completed', { timeout: 30000 });
      await expect(card).toContainText('art-gateway');
      expect(feed.submitted).toEqual([
        kind === 'image'
          ? '/v1/images/generations'
          : kind === 'speech'
            ? '/v1/audio/speech'
            : '/v1/videos',
      ]);
      expect(feed.body).toMatchObject({ model: kind + '-test' });
      const receipt = await page.evaluate(() => window.piarc.mediaAdmin({ op: 'settings' }));
      expect(JSON.parse(receipt) as unknown).toMatchObject({ committedCredits: 0 });
      expect(receipt).not.toContain('fixture-gateway-key');
    });
  });
}

test('THR-04 a gateway rejection never triggers the configured paid fallback', async ({
  page,
  app,
  workspaces,
  mock,
  feed,
}) => {
  await page.evaluate(() => window.piarc.setPreference({ key: 'language', value: 'en' }));
  feed.rejectSubmission(403);
  await openFolder(page, app, await makeWorkspace(workspaces, 'media-gateway-denied', {}));
  await configureAccount(page);
  const settings = await settingsWindow(page);
  await addEndpoint(
    settings,
    'art-gateway',
    mock.baseUrl + '/v1',
    'openai-completions',
    'chat-model',
    'fixture-gateway-key',
  );
  const section = page.getByTestId('media-settings');
  await section.getByLabel('Generation service').selectOption('connection:art-gateway');
  await section.getByLabel('Media API base URL').fill(feed.origin);
  await section.getByLabel('Images API model').fill('image-test');
  await section.getByRole('button', { name: 'Use this connection' }).click();
  await section.getByLabel('Generation service').selectOption('auto');
  await expect
    .poll(
      async () =>
        JSON.parse(
          await page.evaluate(() => window.piarc.mediaAdmin({ op: 'settings' })),
        ) as unknown,
    )
    .toMatchObject({ routing: { selection: 'auto' } });
  await closeSettings(page);
  await startSession(page, 'Draw a cat.', 'native-media-image');
  const approval = page.getByTestId('approval-card');
  await expect(approval).toContainText('art-gateway');
  await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
  await approval.getByRole('button', { name: /^Allow(?: once)?$/i }).click();
  await expect(page.getByTestId('media-generation')).toHaveAttribute('data-phase', 'failed');
  expect(feed.submitted).toEqual(['/v1/images/generations']);
});

test.describe('gateway reference operations', () => {
  test.use({ sameGateway: true });
  test('current chat connection edits its image and animates the authorized result', async ({
    page,
    app,
    workspaces,
    feed,
  }, info) => {
    test.setTimeout(90000);
    await openFolder(page, app, await makeWorkspace(workspaces, 'gateway-references', {}));
    const settings = await settingsWindow(page);
    await addEndpoint(
      settings,
      'art-gateway',
      feed.origin,
      'openai-completions',
      'chat-model',
      'fixture-gateway-key',
    );
    const section = page.getByTestId('media-settings');
    await section.getByLabel('Generation service').selectOption('connection:art-gateway');
    await section.getByLabel('Images API model').fill('image-test');
    await section.getByLabel('Image editing', { exact: true }).check();
    await section.getByLabel('Video API model').fill('video-test');
    await section.getByLabel('Image to video', { exact: true }).check();
    await section.getByRole('button', { name: 'Use this connection' }).click();
    await expect(section.getByRole('button', { name: 'Remove media access' })).toBeVisible();
    await section.screenshot({ path: info.outputPath('authorized-gateway-settings.png') });
    await section.getByLabel('Generation service').selectOption('current');
    await expect
      .poll(
        async () =>
          JSON.parse(
            await page.evaluate(() => window.piarc.mediaAdmin({ op: 'settings' })),
          ) as unknown,
      )
      .toMatchObject({ routing: { selection: 'current' } });
    await closeSettings(page);
    feed.release();
    await startSession(page, 'Draw a kitten.', 'native-media-lineage');
    for (const [i, text] of ['', 'Change the background.', 'Animate the edited image.'].entries()) {
      if (i > 0) {
        await page
          .locator('.conversation .composer-editor[contenteditable=true]')
          .fill(text + ' [[piarc-scenario:native-media-lineage]]');
        await page.locator('.conversation .composer-editor[contenteditable=true]').press('Enter');
      }
      const approval = page.getByTestId('approval-card');
      await expect(approval).toContainText('art-gateway');
      await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
      await approval.getByRole('button', { name: /^Allow(?: once)?$/i }).click();
      await expect(page.getByTestId('media-generation').nth(i)).toHaveAttribute(
        'data-phase',
        'completed',
        { timeout: 30000 },
      );
    }
    expect(feed.submitted).toEqual(['/v1/images/generations', '/v1/images/edits', '/v1/videos']);
    expect(feed.bodies[1]).toMatchObject({
      images: [{ image_url: expect.stringMatching(/^data:image\/png;base64,/u) as unknown }],
    });
    expect(feed.bodies[2]).toMatchObject({
      input_reference: { image_url: expect.stringMatching(/^data:image\/png;base64,/u) as unknown },
    });
  });
});

test.describe('authenticated gateway video recovery', () => {
  test.use({ kind: 'video' });
  test('THR-04 restart queries one receipt, authorizes only the content endpoint and strips the key on redirect', async ({
    page,
    app,
    userDataDir,
    appForm,
    appEnv,
    workspaces,
    mock,
    feed,
  }) => {
    test.setTimeout(90000);
    await openFolder(page, app, await makeWorkspace(workspaces, 'gateway-recover', {}));
    const settings = await settingsWindow(page);
    await addEndpoint(
      settings,
      'art-gateway',
      mock.baseUrl + '/v1',
      'openai-completions',
      'chat-model',
      'fixture-gateway-key',
    );
    const area = page.getByTestId('media-settings');
    await area.getByLabel('Generation service').selectOption('connection:art-gateway');
    await area.getByLabel('Media API base URL').fill(feed.origin);
    await area.getByLabel('Video API model').fill('video-test');
    await area.getByRole('button', { name: 'Use this connection' }).click();
    await expect(area.getByRole('button', { name: 'Remove media access' })).toBeVisible();
    await closeSettings(page);
    const session = await startSession(page, 'Make a short video.', 'native-media-video');
    const approval = page.getByTestId('approval-card');
    await expect(approval).toContainText('art-gateway');
    await app.evaluate(() => globalThis.__piarcTestHooks?.answerConfirm(true));
    await approval.getByRole('button', { name: /^Allow(?: once)?$/i }).click();
    await expect(page.getByTestId('media-generation').getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '35',
      { timeout: 25000 },
    );
    await app.close();
    const next = await relaunch(appForm, userDataDir, appEnv);
    try {
      await row(next.page, session).getByTestId('session-title').click();
      feed.release();
      const media = next.page.getByTestId('media-generation');
      await expect(media).toHaveAttribute('data-phase', 'completed', { timeout: 30000 });
      await expect(media.locator('video')).toBeVisible();
      expect(feed.submitted).toEqual(['/v1/videos']);
      expect(feed.polled).toContain('/v1/videos/gateway-video');
    } finally {
      await next.app.close();
    }
  });
});
