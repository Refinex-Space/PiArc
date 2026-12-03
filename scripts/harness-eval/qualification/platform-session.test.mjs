import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { fileHash, sha } from '../fixtures.mjs';
import { assertPinnedPackage } from './platform-session.mjs';

it('rejects a replaced Core or deferred Host dependency before labeling a packaged trial', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'piarc-frozen-package-'));
  const binary = path.join(dir, 'core.node');
  const files = [
    'agent-host.mjs',
    'bundle-files.json',
    'chunks/c.mjs',
    'node_modules/external/index.js',
    'pi-assets/package.json',
  ];
  try {
    for (const name of [...files, 'node/bin/node', 'core.node']) {
      const filename = path.join(dir, name);
      mkdirSync(path.dirname(filename), { recursive: true });
      writeFileSync(filename, name);
    }
    const expected = {
      nativeModuleSha256: fileHash(binary),
      packagedHostNodeSha256: fileHash(path.join(dir, 'node/bin/node')),
      agentHostPayloadSha256: sha(files.map((name) => name + ':' + sha(name)).join('\n')),
    };
    expect(assertPinnedPackage(binary, dir, expected)).toEqual(expected);
    writeFileSync(binary, 'replacement');
    expect(() => assertPinnedPackage(binary, dir, expected)).toThrow('candidate-package-mismatch');
    writeFileSync(binary, 'core.node');
    writeFileSync(path.join(dir, 'node_modules/external/index.js'), 'changed');
    expect(() => assertPinnedPackage(binary, dir, expected)).toThrow('candidate-package-mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
