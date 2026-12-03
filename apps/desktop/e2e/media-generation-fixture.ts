// Isolated HTTPS media account shared by desktop acceptance and the accessibility journey.
import { createServer } from 'node:https';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { Page } from '@playwright/test';
import { desktopDir } from './app.js';
import { openSettings, closeSettings } from './settings-panel.js';
import { test as sessions, expect } from './sessions.js';

export const formats = {
  image: {
    tool: 'GenerateImage',
    endpoint: 'text_to_image',
    file: 'gradient.png',
    mime: 'image/png',
    model: 'gen4_image',
  },
  video: {
    tool: 'GenerateVideo',
    endpoint: 'text_to_video',
    file: 'motion.mp4',
    mime: 'video/mp4',
    model: 'gen4.5',
  },
  speech: {
    tool: 'GenerateSpeech',
    endpoint: 'text_to_speech',
    file: 'tone.wav',
    mime: 'audio/wav',
    model: 'eleven_multilingual_v2',
  },
} as const;
export type Kind = keyof typeof formats;
interface MediaFeed {
  origin: string;
  ca: string;
  keyFixture: string;
  submitted: string[];
  polled: string[];
  body: unknown;
  bodies: unknown[];
  rejectDownload(value: boolean): void;
  rejectSubmission(status: number): void;
  setProgress(value: number | undefined): void;
  release(): void;
  hold(): void;
}
export const mediaTest = sessions.extend<{
  kind: Kind;
  feed: MediaFeed;
  conversationWire: 'anthropic' | 'openai';
}>({
  conversationWire: ['anthropic', { option: true }],
  userDataDir: async ({ userDataDir, mock, conversationWire, kind }, use) => {
    if (conversationWire === 'openai') {
      await writeFile(
        path.join(userDataDir, 'pi', 'models.json'),
        JSON.stringify({
          providers: {
            'deepseek-fixture': {
              baseUrl: mock.baseUrl + '/v1',
              api: 'openai-completions',
              headers: { 'x-piarc-scenario': 'native-media-lineage' },
              apiKey: 'test-only-chat',
              models: [
                {
                  id: 'deepseek-fixture-chat',
                  name: 'DeepSeek protocol fixture',
                  input: ['text'],
                  reasoning: false,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 200000,
                  maxTokens: 4096,
                },
              ],
            },
          },
        }),
      );
    }
    if (conversationWire === 'anthropic') {
      const file = path.join(userDataDir, 'pi', 'models.json');
      const config = JSON.parse(await readFile(file, 'utf8')) as {
        providers: Record<string, { headers?: Record<string, string> }>;
      };
      const provider = config.providers['piarc-mock'];
      if (!provider) throw new Error('Missing test conversation provider');
      provider.headers = { 'x-piarc-scenario': 'native-media-' + kind };
      await writeFile(file, JSON.stringify(config));
    }
    await use(userDataDir);
  },
  kind: ['image', { option: true }],
  // Playwright requires fixture destructuring even when the test server has no dependencies.
  // eslint-disable-next-line no-empty-pattern
  feed: async ({}, use) => {
    const tls = path.resolve(desktopDir, '../../crates/piarc-testkit/fixtures/tls');
    const originals = await Promise.all(
      Object.entries(formats).map(
        async ([key, f]) =>
          [
            key,
            await readFile(
              path.resolve(desktopDir, '../../tests/scenarios/fixtures/media', f.file),
            ),
          ] as const,
      ),
    );
    const data = new Map(originals);
    const portrait = await readFile(
      path.resolve(desktopDir, '../../tests/scenarios/fixtures/media/portrait.mp4'),
    );
    const portraitJobs = new Set<string>();

    const jobs = new Map<string, Kind>();
    const cancelled = new Set<string>();
    let progress: number | undefined = 0.4;
    const bodies: unknown[] = [];
    let brokenDownload = false,
      submissionError = 0;
    const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'piarc-media-restart-'));
    const keyFixture = path.join(fixtureDir, 'fixture.bin');
    await writeFile(keyFixture, randomBytes(32), { mode: 0o600 });
    const submitted: string[] = [],
      polled: string[] = [];
    let released = false,
      body: unknown;
    const server = createServer(
      {
        key: await readFile(path.join(tls, 'server.test.key')),
        cert: await readFile(path.join(tls, 'server.test.crt')),
      },
      (req, res) => {
        const json = (status: number, v: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(v));
        };
        if (req.url?.startsWith('/original/')) {
          const k = jobs.get(req.url.slice('/original/'.length));
          const bytes = portraitJobs.has(req.url.slice('/original/'.length))
            ? portrait
            : k
              ? data.get(k)
              : undefined;
          if (!k || !bytes || req.headers.authorization) {
            json(400, {});
            return;
          }
          if (brokenDownload) {
            json(503, {});
            return;
          }
          res.writeHead(200, { 'content-type': formats[k].mime, 'content-length': bytes.length });
          res.end(bytes);
          return;
        }
        if (
          req.headers.authorization !== 'Bearer local-media-test-fixture' ||
          req.headers['x-runway-version'] !== '2024-11-06'
        ) {
          json(403, {});
          return;
        }
        if (
          req.method === 'POST' &&
          req.url &&
          [
            '/v1/text_to_image',
            '/v1/text_to_video',
            '/v1/image_to_video',
            '/v1/video_to_video',
            '/v1/text_to_speech',
          ].includes(req.url)
        ) {
          submitted.push(req.url);
          const endpoint = req.url;
          const id = submitted.length === 1 ? 'task-one' : 'task-' + String(submitted.length);
          let raw = '';
          req.setEncoding('utf8');
          req.on('data', (v: string) => {
            raw += v;
          });
          req.on('end', () => {
            body = JSON.parse(raw) as unknown;
            bodies.push(body);
            if (submissionError === -1) {
              req.socket.destroy();
              return;
            }
            if (submissionError) {
              json(submissionError, {});
              return;
            }
            const k =
              endpoint === '/v1/text_to_image'
                ? 'image'
                : endpoint === '/v1/text_to_speech'
                  ? 'speech'
                  : 'video';
            if (
              typeof body === 'object' &&
              body !== null &&
              (('ratio' in body && body.ratio === '720:1280') ||
                ('videoUri' in body &&
                  body.videoUri === 'data:video/mp4;base64,' + portrait.toString('base64')))
            )
              portraitJobs.add(id);
            jobs.set(id, k);
            json(200, { id, estimatedCost: { credits: 6 } });
          });
          return;
        }
        const id = req.url?.slice('/v1/tasks/'.length);
        if (id && jobs.has(id) && req.url?.startsWith('/v1/tasks/')) {
          if (req.method === 'DELETE') {
            cancelled.add(id);
            json(204, {});
            return;
          }
          if (req.method === 'GET') {
            polled.push(req.url);
            if (cancelled.has(id)) {
              json(200, { id, status: 'CANCELLED', cost: { credits: 0 } });
              return;
            }
            const addr = server.address();
            if (!addr || typeof addr === 'string') {
              json(500, {});
              return;
            }
            json(
              200,
              released
                ? {
                    id,
                    status: 'SUCCEEDED',
                    output: [`https://localhost:${String(addr.port)}/original/${id}`],
                    cost: { credits: 5 },
                  }
                : { id, status: 'RUNNING', ...(progress === undefined ? {} : { progress }) },
            );
            return;
          }
        }
        json(404, {});
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture endpoint');
    try {
      await use({
        origin: `https://localhost:${String(address.port)}/v1`,
        keyFixture,
        bodies,
        setProgress(v) {
          progress = v;
        },
        rejectDownload(v) {
          brokenDownload = v;
        },
        rejectSubmission(v) {
          submissionError = v;
        },
        ca: path.join(tls, 'ca.test.crt'),
        submitted,
        polled,
        get body() {
          return body;
        },
        hold() {
          released = false;
        },
        release() {
          released = true;
        },
      });
    } finally {
      await rm(fixtureDir, { force: true, recursive: true });
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => {
          if (e) reject(e);
          else resolve();
        }),
      );
    }
  },
  appEnv: async ({ appEnv, feed }, use) => use({ ...appEnv, ...mediaFixtureEnv(feed) }),
});
export async function configureAccount(page: Page) {
  await openSettings(page);
  await page.getByTestId('settings-nav-providers').click();
  const settings = page.getByTestId('media-settings');
  await settings.locator('input[type=password]').fill('local-media-test-fixture');
  await settings.locator('input[type=number]').fill('900');
  await settings.getByRole('button', { name: 'Save settings' }).click();
  await expect(settings.locator('input[type=password]')).toHaveValue('');
  await closeSettings(page);
}

export function mediaFixtureEnv(feed: MediaFeed): Record<string, string> {
  return {
    PIARC_TEST_MEDIA_ORIGIN: feed.origin,
    PIARC_TEST_MEDIA_CA: feed.ca,
    PIARC_TEST_MEDIA_RESTART_FIXTURE: feed.keyFixture,
  };
}
