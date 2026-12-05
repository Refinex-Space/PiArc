// B2.5.1: how the panel shows that PiArc is driving the browser. While a script acts, its Space
// is a colored group in the tab strip (a pointer mark, no text label), the page carries the agent
// cursor with the action's label, and the shield over the page glows at the edges; when the run
// ends the cursor leaves and the glow goes with the shield. Screenshots (the panel, the page and
// the composited window) go to the evidence folder for review.
import { execFileSync } from 'node:child_process';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ElectronApplication, Page, TestInfo } from '@playwright/test';

import type { BrowserObservation, BrowserScriptObservation } from '../src/shared/test-hooks.js';
import { chooseTool } from './session-tools.js';
import { expect, focusMain, test } from './sessions.js';
import { idle, openSession, screenshots } from './t19.js';

let server: Server;
let origin = '';

const PAGE = [
  '<!doctype html><title>Agent fixture</title>',
  '<body style="font:16px system-ui;padding:40px;background:#fafafa">',
  '<h1>Checkout</h1>',
  '<label>City <input id="city" name="city"></label> ',
  '<button id="save" onclick="document.getElementById(\'out\').textContent = \'Saved\'">Save</button>',
  '<p id="out"></p></body>',
].join('');

test.beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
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

function run(
  app: ElectronApplication,
  sessionId: string,
  script: string,
): Promise<BrowserScriptObservation | null> {
  return app.evaluate(
    async (_electron, args) => {
      const hooks = globalThis.__piarcTestHooks;
      if (hooks === undefined) throw new Error('No test hooks: build the development flavor');
      return hooks.browserScript(args.sessionId, args.script, 60_000);
    },
    { sessionId, script },
  );
}

async function observe(app: ElectronApplication, sessionId: string): Promise<BrowserObservation> {
  return app.evaluate(async (_electron, id) => {
    const hooks = globalThis.__piarcTestHooks;
    if (hooks === undefined) throw new Error('No test hooks: build the development flavor');
    return hooks.browser(id);
  }, sessionId);
}

/** PNG bytes (base64) of the agent's page (the cursor is drawn into it). */
async function capturePage(app: ElectronApplication): Promise<string> {
  return app.evaluate(async ({ webContents }, start) => {
    const found = webContents.getAllWebContents().find((c) => c.getURL().startsWith(start));
    if (found === undefined) throw new Error('no agent page');
    return (await found.capturePage()).toPNG().toString('base64');
  }, origin);
}

/** Whether the agent cursor is on the agent's page (read from its isolated world). */
async function cursorShown(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(async ({ webContents }, start) => {
    const found = webContents.getAllWebContents().find((c) => c.getURL().startsWith(start));
    if (found === undefined) return false;
    const shown: unknown = await found.executeJavaScriptInIsolatedWorld(7301, [
      { code: 'Boolean(globalThis.__piarcAgentCursor && globalThis.__piarcAgentCursor.shown)' },
    ]);
    return shown === true;
  }, origin);
}

/** The window as the screen shows it: the native page views composited under the panel. */
async function captureScreen(app: ElectronApplication, page: Page, file: string): Promise<void> {
  await focusMain(app);
  const rect = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible());
    if (window === undefined) throw new Error('no main window');
    window.setAlwaysOnTop(true);
    return process.platform === 'win32'
      ? screen.dipToScreenRect(window, window.getBounds())
      : window.getBounds();
  });
  await page.waitForTimeout(500);
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Drawing',
      `$b = New-Object System.Drawing.Bitmap ${String(rect.width)}, ${String(rect.height)}`,
      '$g = [System.Drawing.Graphics]::FromImage($b)',
      `$g.CopyFromScreen(${String(rect.x)}, ${String(rect.y)}, 0, 0, $b.Size)`,
      '$b.Save($env:PIARC_CAPTURE, [System.Drawing.Imaging.ImageFormat]::Png)',
    ].join('; ');
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, PIARC_CAPTURE: file },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else if (process.platform === 'darwin') {
    execFileSync('screencapture', [
      '-x',
      `-R${String(rect.x)},${String(rect.y)},${String(rect.width)},${String(rect.height)}`,
      file,
    ]);
  }
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.setAlwaysOnTop(false);
    }
  });
}

function save(info: TestInfo, name: string, base64: string): void {
  writeFileSync(info.outputPath(name), Buffer.from(base64, 'base64'));
}

test('B2.5.1: the agent at work shows as a colored group, a cursor and a glow', async ({
  app,
  page,
  workspaces,
}, info) => {
  test.setTimeout(120_000);
  const { id } = await openSession(app, page, workspaces, 'Agent visuals', 't18-chat', 'Hello');
  await idle(page);
  // The user's own tab first: it lets the agent's pages reach the fixture's port.
  await chooseTool(page, 'preview');
  await expect(page.getByTestId('tile-preview')).toBeVisible();
  const input = page.getByTestId('browser-address');
  await input.click();
  await input.fill(`${origin}/`);
  await input.press('Enter');
  await expect(page.getByTestId('browser-tab').first()).toHaveText(/Agent fixture/, {
    timeout: 20_000,
  });

  const working = run(
    app,
    id,
    `const task = await taskSpace("Checkout review");
const page = task.page("p1");
await page.goto(${JSON.stringify(`${origin}/`)});
await page.fill("#city", "Paris");
await page.click("#save", { label: "Saving the city" });
await page.waitForTimeout(25000);`,
  );
  void working.then((answer) => {
    // A run that ends early (a script error) explains a missing bar.
    if (answer?.error) console.log('[visuals] run ended:', answer.error.code, answer.error.message);
  });
  // Show the agent's tab: the bar, the shield and the glow follow the tab on screen.
  const agentTab = page.locator(
    '.browser-space[data-space-kind="agent"] [data-testid="browser-tab"]',
  );
  await expect(agentTab).toHaveText(/Agent fixture/, { timeout: 20_000 });
  await agentTab.click();
  await expect(page.getByTestId('browser-agent-bar')).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await observe(app, id)).shielded).toBe(true);
  await expect.poll(() => cursorShown(app), { timeout: 10_000 }).toBe(true);

  // The Space is a group marked by its pointer; its name is the mark's tooltip, not text.
  const mark = page.getByTestId('browser-space-mark');
  await expect(mark).toBeVisible();
  await expect(mark).toHaveAttribute('aria-label', /Checkout review/);
  await expect(mark).toHaveText('');
  await expect(page.locator('.browser-space[data-running="true"]')).toHaveCount(1);
  await expect(page.getByTestId('browser-tabs')).not.toContainText('Checkout review');

  // Let the entrance, the travel and the ripple settle.
  await page.waitForTimeout(1200);
  await page.getByTestId('tile-preview').screenshot({ path: info.outputPath('panel-running.png') });
  save(info, 'page-cursor.png', await capturePage(app));
  const screen = info.outputPath('window-running.png');
  await captureScreen(app, page, screen);
  if (existsSync(screen)) expect(statSync(screen).size).toBeGreaterThan(10_000);

  // The strip in both themes (the page itself is a native view, not in these).
  await screenshots(page, info, 'strip-running');

  // Stop the call: the cursor leaves the page and the glow goes with the shield.
  await page.getByTestId('browser-agent-bar').getByTestId('browser-stop').click();
  const stopped = await working;
  expect(stopped?.error?.code).toBe('PIARC_STOPPED');
  await expect.poll(async () => (await observe(app, id)).shielded).toBe(false);
  await expect.poll(() => cursorShown(app)).toBe(false);
  await expect(page.locator('.browser-space[data-running="true"]')).toHaveCount(0);
  await page.waitForTimeout(500);
  await page.getByTestId('tile-preview').screenshot({ path: info.outputPath('panel-idle.png') });
});
