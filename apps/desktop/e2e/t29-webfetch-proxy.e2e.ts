// A real mock-model turn through the Core's WebFetch. The proxy only records CONNECT
// authorities and refuses them. The target is an allowlisted documentation address.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, test } from './sessions.js';
import { idle, openSession, prefer } from './t19.js';

test.use({ appEnv: { PIARC_TEST_WEB_ALLOWLIST: '192.0.2.85' } });
test.beforeEach(async ({ userDataDir }) => {
  const file = path.join(userDataDir, 'settings.json');
  const current = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  await writeFile(
    file,
    JSON.stringify({ ...current, permissions: { allow: ['WebFetch(domain:192.0.2.85)'] } }),
  );
});

test('WebFetch uses the selected proxy and distinguishes three searches on the same host', async ({
  app,
  page,
  workspaces,
}) => {
  const connections: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    connections.push(request.url ?? '');
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('no proxy port');
    await prefer(page, {
      key: 'proxy',
      value: { mode: 'manual', url: 'http://127.0.0.1:' + String(address.port) },
    });
    await openSession(
      app,
      page,
      workspaces,
      'proxy fixture',
      't29-webfetch-proxy',
      'Check the three pages.',
    );
    await expect.poll(() => connections.length, { timeout: 10000 }).toBe(3);
    await idle(page);
    expect(connections).toEqual(Array<string>(3).fill('192.0.2.85:443'));
    const group = page.getByTestId('tool-group');
    await expect(group.getByTestId('tool-summary')).toHaveText('Fetched 3 pages · 192.0.2.85');
    await group.getByTestId('tool-group-toggle').click();
    const calls = group.getByTestId('tool-call');
    await expect(calls).toHaveCount(3);
    for (const [i, query] of ['alpha', 'beta', 'gamma'].entries()) {
      await expect(calls.nth(i)).toContainText(query);
    }
    await calls.first().getByRole('button').first().click();
    await expect(calls.first()).toContainText('407');
  } finally {
    await new Promise<void>((resolve, reject) =>
      proxy.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});
