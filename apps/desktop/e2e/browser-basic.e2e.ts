import { chooseTool, splitTool } from './session-tools.js';
// B1 of the built-in browser (ADR-0088, design addendum section 3.1): the preview tool opens
// pages of a local fixture server in its own partition, keeps the native view on the panel's
// viewport, hides it behind a still frame while a menu covers it, and keeps guests away from
// the app's preload and the terminal's real-input rule.
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';

import type { ElectronApplication, Page } from '@playwright/test';

import type { BrowserObservation } from '../src/shared/test-hooks.js';
import { expect, test } from './sessions.js';
import { idle, openSession } from './t19.js';

const PAGES: Record<string, string> = {
  '/': '<!doctype html><title>Fixture home</title><h1>Fixture home</h1><a href="/second">Second page</a><a href="/popup" target="_blank">Popup</a>',
  '/second': '<!doctype html><title>Second page</title><p>Second</p>',
  '/popup': '<!doctype html><title>Popup page</title><p>Popup</p>',
  '/probe':
    '<!doctype html><title>Probe</title><script>document.title = [typeof window.piarc, typeof require, typeof process].join(",")</script>',
};

let server: Server;
let origin = '';

test.beforeAll(async () => {
  server = createServer((request, response) => {
    const body = PAGES[request.url ?? '/'];
    if (body === undefined) {
      response.writeHead(404).end('missing');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
});

async function observe(app: ElectronApplication, sessionId: string): Promise<BrowserObservation> {
  return app.evaluate(async (_electron, id) => {
    const hooks = globalThis.__piarcTestHooks;
    if (hooks === undefined) throw new Error('No test hooks: build the development flavor');
    return hooks.browser(id);
  }, sessionId);
}

async function openPreview(page: Page): Promise<void> {
  await chooseTool(page, 'preview');
  await expect(page.getByTestId('tile-preview')).toBeVisible();
  await expect(page.getByTestId('browser-start')).toBeVisible();
}

async function go(page: Page, address: string): Promise<void> {
  const input = page.getByTestId('browser-address');
  await input.click();
  await input.fill(address);
  await input.press('Enter');
}

test('opens local pages in tabs on the panel viewport, follows links and popups', async ({
  app,
  page,
  workspaces,
}, info) => {
  test.setTimeout(120_000);
  const { id } = await openSession(app, page, workspaces, 'Browser basic', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  await go(page, origin.replace('http://', ''));
  await expect(page.getByTestId('browser-tab')).toHaveText(['Fixture home']);
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.host).toBe('panel');
  const seen = await observe(app, id);
  const viewport = await page.getByTestId('browser-viewport').boundingBox();
  const bounds = seen.tabs[0]?.bounds;
  expect(viewport).not.toBeNull();
  expect(bounds).not.toBeNull();
  // The workbench runs at zoom 1, so CSS pixels are the window's DIPs (B1.5.1).
  if (viewport !== null && bounds !== null && bounds !== undefined) {
    expect(Math.abs(bounds.x - viewport.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.y - viewport.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.width - viewport.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.height - viewport.height)).toBeLessThanOrEqual(1);
  }
  expect(seen.partition).toMatch(/^persist:piarc-browser-[0-9a-f]{16}$/);
  await expect(page.getByTestId('browser-site')).toHaveAttribute('data-security', 'local');

  // Navigation and history.
  await go(page, `${origin}/second`);
  await expect(page.getByTestId('browser-tab')).toHaveText(['Second page']);
  await page.getByTestId('browser-back').click();
  await expect(page.getByTestId('browser-tab')).toHaveText(['Fixture home']);
  await page.screenshot({ path: info.outputPath('browser-basic.png') });

  // New tab, switch, close.
  await page.getByTestId('browser-new-tab').click();
  await expect(page.getByTestId('browser-tab')).toHaveCount(2);
  await expect(page.getByTestId('browser-address')).toBeFocused();
  await go(page, `${origin}/second`);
  await expect(page.getByTestId('browser-tab').nth(1)).toHaveText('Second page');
  await page.getByTestId('browser-tab').first().click();
  await expect
    .poll(async () => {
      const tabs = (await observe(app, id)).tabs;
      return tabs.map((tab) => tab.host);
    })
    .toEqual(['panel', 'parking']);
  // The close control is for the pointer (keys close a focused tab with Delete).
  await page.getByTestId('browser-tab').nth(1).getByTestId('browser-tab-close').click();
  await expect(page.getByTestId('browser-tab')).toHaveCount(1);
  await page.getByTestId('browser-new-tab').click();
  await expect(page.getByTestId('browser-tab')).toHaveCount(2);
  await page.getByTestId('browser-tab').nth(1).focus();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('browser-tab')).toHaveCount(1);
});

test('THR-11 guests reach neither the preload nor Node', async ({ app, page, workspaces }) => {
  test.setTimeout(120_000);
  const { id } = await openSession(app, page, workspaces, 'Browser isolation', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  await go(page, `${origin}/probe`);
  await expect(page.getByTestId('browser-tab')).toHaveText(['undefined,undefined,undefined']);
  const seen = await observe(app, id);
  expect(seen.tabs[0]?.pageUrl).toBe(`${origin}/probe`);
});

// ADR-0088 rule 5, B1.7.3: a guest's WebRTC never leaves around Core's proxy, and its loopback
// traffic goes through the proxy too.
test('THR-16 guests send WebRTC and loopback traffic only through the proxy', async ({
  app,
  page,
  workspaces,
}) => {
  test.setTimeout(90_000);
  await openSession(app, page, workspaces, 'Browser WebRTC', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  await go(page, origin);
  await expect(page.getByTestId('browser-tab')).toHaveText(['Fixture home']);
  const guest = await app.evaluate(async ({ webContents }, url) => {
    const contents = webContents.getAllWebContents().find((c) => c.getURL().startsWith(url));
    if (contents === undefined) throw new Error('no guest');
    return {
      webrtc: contents.getWebRTCIPHandlingPolicy(),
      proxy: await contents.session.resolveProxy(url),
    };
  }, origin);
  expect(guest.webrtc).toBe('disable_non_proxied_udp');
  expect(guest.proxy).toMatch(/^PROXY 127\.0\.0\.1:\d+$/u);
});

test('a menu over the page hides it behind a still frame', async ({ app, page, workspaces }) => {
  test.setTimeout(120_000);
  const { id } = await openSession(app, page, workspaces, 'Browser occlusion', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  await go(page, origin);
  await expect(page.getByTestId('browser-tab')).toHaveText(['Fixture home']);
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.visible).toBe(true);
  await page.getByTestId('browser-more').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect.poll(async () => (await observe(app, id)).placement?.occluded).toBe(true);
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.visible).toBe(false);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.visible).toBe(true);
  // A select's top-layer picker must also stay above the native page, including on keyboard open.
  await page.getByTestId('browser-device-toggle').click();
  const preset = page.getByTestId('browser-device').getByRole('combobox').first();
  await expect(preset).toHaveCSS('appearance', 'base-select');
  await preset.focus();
  await preset.press('Space');
  await expect(preset.locator('option:checked')).toBeVisible();
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.visible).toBe(false);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.visible).toBe(true);
});

/**
 * What the occlusion check (`renderer/browser/occlusion.ts`) may see over the viewport: the
 * element at each sample point that is not the viewport or a divider, and the open menus,
 * tooltips and dialogs that intersect it. Only a message for a failed expectation.
 */
async function coverOf(page: Page): Promise<string> {
  return page.evaluate(() => {
    const viewport = document.querySelector('[data-testid="browser-viewport"]');
    if (viewport === null) return 'no viewport';
    const rect = viewport.getBoundingClientRect();
    const name = (element: Element) =>
      [
        element.tagName.toLowerCase(),
        element.getAttribute('data-testid') ?? '',
        element.getAttribute('role') ?? '',
        typeof element.className === 'string' ? element.className : '',
      ].join('|');
    const hits = new Set<string>();
    for (let row = 0; row < 5; row += 1) {
      for (let column = 0; column < 5; column += 1) {
        const x = rect.left + 4 + ((rect.width - 8) * column) / 4;
        const y = rect.top + 4 + ((rect.height - 8) * row) / 4;
        const hit = document.elementFromPoint(x, y);
        if (hit === null || hit === viewport || viewport.contains(hit)) continue;
        if (hit.closest('[role="separator"]') !== null) continue;
        hits.add(`${String(Math.round(x))},${String(Math.round(y))} ${name(hit)}`);
      }
    }
    const overlays = [
      ...document.querySelectorAll('[role="menu"], [role="tooltip"], [role="dialog"], .tooltip'),
    ]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        return (
          box.width > 0 &&
          box.left < rect.right &&
          box.right > rect.left &&
          box.top < rect.bottom &&
          box.bottom > rect.top
        );
      })
      .map(name);
    const occluded = viewport.getAttribute('data-occluded') ?? '';
    return `viewport ${JSON.stringify(rect)} occluded=${occluded}; hits [${[...hits].join('; ')}]; overlays [${overlays.join('; ')}]`;
  });
}

test('the workbench tab menu acts on the clicked background tab', async ({
  app,
  page,
  workspaces,
}) => {
  await openSession(app, page, workspaces, 'Tab menu targets', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  await go(page, origin);
  const tabs = page.getByTestId('browser-tab');
  await expect(tabs.first()).toHaveText('Fixture home');
  const firstId = await tabs.first().getAttribute('data-tab');
  await page.getByTestId('browser-new-tab').click();
  await expect(tabs).toHaveCount(2);
  await tabs.first().click({ button: 'right' });
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'false');
  const menu = page.getByTestId('browser-tab-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId('menu-copy')).not.toHaveAttribute('aria-disabled', 'true');
  await menu.getByTestId('menu-others').click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.first()).toHaveAttribute('data-tab', firstId ?? '');
  await expect(tabs.first()).toHaveText('Fixture home');
});

test('a tool tiled under the preview leaves the page shown', async ({ app, page, workspaces }) => {
  test.setTimeout(120_000);
  const { id } = await openSession(app, page, workspaces, 'Browser tiled', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  await go(page, origin);
  await expect(page.getByTestId('browser-tab')).toHaveText(['Fixture home']);
  // The divider between the two tiles reaches a few pixels into the page's edge to be easy
  // to grab; it is part of the frame, not something over the page.
  await chooseTool(page, 'background-tasks');
  await expect(page.getByTestId('tile-preview')).toBeHidden();
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.host).toBe('parking');
  await splitTool(page, 'background-tasks', 'preview', 'below');
  await expect(page.getByTestId('browser-tab')).toHaveText('Fixture home');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tile-divider-tools')).toBeVisible();
  // The menu closing and the tile mounting can cover the page for a moment on a slow runner
  // (CI run 46357637074, packaged on Windows, three times in a row; not reproduced locally):
  // it is shown once the tiles settle, and then it stays shown.
  await expect
    .poll(
      async () =>
        (await observe(app, id)).placement?.occluded === false ? 'shown' : await coverOf(page),
      { timeout: 10_000 },
    )
    .toBe('shown');
  for (let i = 0; i < 10; i += 1) {
    const seen = await observe(app, id);
    expect(seen.placement?.occluded, await coverOf(page)).toBe(false);
    expect(seen.tabs[0]?.visible).toBe(true);
    await page.waitForTimeout(150);
  }
});

test('closing the tool parks the page and reopening shows it again', async ({
  app,
  page,
  workspaces,
}) => {
  test.setTimeout(120_000);
  const { id } = await openSession(app, page, workspaces, 'Browser parking', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  await go(page, origin);
  await expect(page.getByTestId('browser-tab')).toHaveText(['Fixture home']);
  await page.getByTestId('tile-close-preview').click();
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.host).toBe('parking');
  await chooseTool(page, 'preview');
  await expect(page.getByTestId('browser-tab')).toHaveText(['Fixture home']);
  await expect.poll(async () => (await observe(app, id)).tabs[0]?.host).toBe('panel');
});

test('workspace files open through the workspace scheme with their relative resources', async ({
  app,
  page,
  workspaces,
}) => {
  test.setTimeout(120_000);
  const { id } = await openSession(app, page, workspaces, 'Browser files', 't18-chat', 'Hello', {
    'site/index.html':
      '<!doctype html><title>Workspace page</title><link rel="stylesheet" href="style.css">' +
      '<p id="p">styled</p><script>addEventListener("load", () => { document.title = ' +
      '"Workspace page " + getComputedStyle(document.getElementById("p")).color; });</script>',
    'site/style.css': '#p { color: rgb(1, 2, 3); }',
  });
  await idle(page);
  await openPreview(page);
  await go(page, './site/index.html');
  await expect(page.getByTestId('browser-tab')).toHaveText(['Workspace page rgb(1, 2, 3)']);
  const seen = await observe(app, id);
  expect(seen.tabs[0]?.pageUrl).toMatch(/^piarc-browse:\/\/[0-9a-f]{16}\/site\/index\.html$/);
  await expect(page.getByTestId('browser-site')).toHaveAttribute('data-security', 'file');
  // A path outside the workspace is refused before anything loads.
  await go(page, '/etc/hosts');
  await expect(
    page.getByText('Only files inside this session’s workspace open in the browser.'),
  ).toBeVisible();
});

// accessibility.md, composite fields: the address bar shows one focus ring, on its rounded
// field; the input inside never adds its own rectangular outline (pointer or keyboard focus).
test('the address bar shows a single focus ring on its field', async ({
  app,
  page,
  workspaces,
}) => {
  test.setTimeout(90_000);
  await openSession(app, page, workspaces, 'Address focus', 't18-chat', 'Hello');
  await idle(page);
  await openPreview(page);
  const input = page.getByTestId('browser-address');
  const rings = () =>
    input.evaluate((el) => {
      const outline = (node: Element) => {
        const style = getComputedStyle(node);
        return style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth);
      };
      const field = el.closest('.browser-address');
      return { input: outline(el), field: field === null ? -1 : outline(field) };
    });
  await input.click();
  await expect.poll(rings).toEqual({ input: 0, field: 1 });
  await page.getByTestId('browser-start').click();
  await input.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await expect.poll(rings).toEqual({ input: 0, field: 1 });
});

test.describe('browser upstream routing', () => {
  // Both names map to the local fixture on the direct route only.
  test.use({
    // eslint-disable-next-line no-empty-pattern -- Playwright requires fixture destructuring.
    appEnv: async ({}, use) => {
      await use({
        PIARC_TEST_SANDBOX_HOSTS:
          'external.test=' +
          String((server.address() as AddressInfo).port) +
          ',bypass.test=' +
          String((server.address() as AddressInfo).port),
      });
    },
  });
  test('the browser follows per-site system proxy rules and switches to a manual upstream', async ({
    app,
    page,
    workspaces,
  }) => {
    const { id } = await openSession(app, page, workspaces, 'Browser routes', 't18-chat', 'Hello');
    await idle(page);
    await openPreview(page);
    // Chromium resolves the system profile in the main process, independently of the
    // guarded guest partition. This test supplies a real fixed proxy and bypass list there.
    const log: string[] = [];
    const tunnels = new Set<Duplex>();
    const proxy = createServer();
    proxy.on('connect', (req, socket) => {
      tunnels.add(socket);
      socket.once('close', () => {
        tunnels.delete(socket);
      });
      log.push(req.url ?? '');
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', () =>
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n<title>Proxied fixture</title>',
        ),
      );
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const endpoint = '127.0.0.1:' + String((proxy.address() as AddressInfo).port);
    try {
      await app.evaluate(
        async ({ session }, server) =>
          session.defaultSession.setProxy({
            mode: 'fixed_servers',
            proxyRules: server,
            proxyBypassRules: 'bypass.test',
          }),
        endpoint,
      );
      await go(page, 'http://external.test/first');
      await expect.poll(() => log.includes('203.0.113.1:80'), { timeout: 7000 }).toBe(true);
      await expect(page.getByTestId('browser-tab')).toHaveText(['Proxied fixture']);
      await go(page, 'http://bypass.test/second');
      await expect(page.getByTestId('browser-tab')).toHaveText(['Second page']);
      expect((await observe(app, id)).tabs[0]?.pageUrl).toBe('http://bypass.test/second');
      expect(log).not.toContain('203.0.113.2:80');
      const pac =
        'data:application/x-ns-proxy-autoconfig;base64,' +
        Buffer.from(
          'function FindProxyForURL(url, host) { return host === "external.test" && !url.endsWith("/second") ? "PROXY ' +
            endpoint +
            '" : "DIRECT"; }',
        ).toString('base64');
      await app.evaluate(
        async ({ session }, script) =>
          session.defaultSession.setProxy({ mode: 'pac_script', pacScript: script }),
        pac,
      );
      await go(page, 'http://external.test/second');
      await expect(page.getByTestId('browser-tab')).toHaveText(['Second page']);
      await go(page, 'http://external.test/pac-proxy');
      await expect(page.getByTestId('browser-tab')).toHaveText(['Proxied fixture']);
      await page.evaluate(
        (url) => window.piarc.setPreference({ key: 'proxy', value: { mode: 'manual', url } }),
        'http://' + endpoint,
      );
      await go(page, 'http://bypass.test/second');
      await expect.poll(() => log.includes('203.0.113.2:80')).toBe(true);
    } finally {
      await app.evaluate(async ({ session }) =>
        session.defaultSession.setProxy({ mode: 'system' }),
      );
      for (const tunnel of tunnels) tunnel.destroy();
      await new Promise<void>((resolve) =>
        proxy.close(() => {
          resolve();
        }),
      );
    }
  });
});
