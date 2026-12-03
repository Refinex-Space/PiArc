// Serve the packaging cache over test-only HTTPS. Runtime downloads still go through Core.
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import path from 'node:path';

import { CACHE_DIR, readLock } from '../../../scripts/dev/fetch-binaries.mjs';
import { desktopDir } from './app.js';
import { test as sessions } from './sessions.js';

export function projectPathWithoutNode(): string {
  if (process.platform !== 'win32') return ['/usr/bin', '/bin'].join(path.delimiter);
  const windows = process.env.SystemRoot;
  if (!windows) throw new Error('Missing Windows system directory');
  const system = path.join(windows, 'System32');
  return [system, path.join(system, 'WindowsPowerShell', 'v1.0')].join(path.delimiter);
}

interface NodeFeed {
  origin: string;
  ca: string;
  version: string;
  sha256: string;
  downloads: number;
  holdResponse(): () => void;
}

export const test = sessions.extend<{ nodeFeed: NodeFeed; corruptArchive: boolean }>({
  corruptArchive: [false, { option: true }],
  nodeFeed: async ({ corruptArchive }, use) => {
    const node = readLock().node;
    const archive = node?.artefacts[process.platform + '-' + process.arch];
    if (!node || !archive) throw new Error('Missing locked Node distribution for this platform');
    const pathname = new URL(archive.url).pathname;
    const file = path.join(CACHE_DIR, 'node', path.basename(pathname));
    const tls = path.resolve(desktopDir, '../../crates/piarc-testkit/fixtures/tls');
    let downloads = 0;
    let gate: PromiseWithResolvers<undefined> | undefined;
    const server = createServer(
      {
        key: await readFile(path.join(tls, 'server.test.key')),
        cert: await readFile(path.join(tls, 'server.test.crt')),
      },
      (request, response) => {
        if (request.method !== 'GET' || request.url !== pathname) {
          response.writeHead(404).end();
          return;
        }
        downloads++;
        const send = () => {
          if (response.destroyed) return;
          response.writeHead(200, {
            'content-length': archive.size,
            'content-type': 'application/octet-stream',
          });
          if (corruptArchive) response.write(Buffer.from([0]));
          const stream = createReadStream(file, { start: corruptArchive ? 1 : 0 });
          stream.on('error', (error) => response.destroy(error));
          response.on('close', () => {
            stream.destroy();
          });
          stream.pipe(response);
        };
        if (gate) void gate.promise.then(send);
        else send();
      },
    );
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing Node test origin');
    try {
      await use({
        origin: 'https://127.0.0.1:' + String(address.port),
        ca: path.join(tls, 'ca.test.crt'),
        version: node.version,
        sha256: archive.sha256,
        holdResponse() {
          if (gate) throw new Error('The test response is already held');
          const held = Promise.withResolvers<undefined>();
          gate = held;
          return () => {
            held.resolve(undefined);
          };
        },
        get downloads() {
          return downloads;
        },
      });
    } finally {
      gate?.resolve(undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  },
  appEnv: async ({ nodeFeed, appEnv }, use) => {
    await use({
      ...appEnv,
      PIARC_TEST_TOOLCHAIN_PATH: projectPathWithoutNode(),
      PIARC_TEST_TOOLCHAIN_ORIGIN: nodeFeed.origin,
      PIARC_TEST_TOOLCHAIN_CA: nodeFeed.ca,
    });
  },
});
