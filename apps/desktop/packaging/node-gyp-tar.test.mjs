import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, test } from 'vitest';

import { applyNodeGypTarBackport } from './node-gyp-tar.mjs';

test('passes the checksummed stream to tar and leaves local tarballs alone', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'piarc-node-gyp-'));
  const file = path.join(directory, 'install.js');
  const install = [
    'await tar.extract({ file: tarPath });',
    'await pipeline(response.body, checksum,',
    '              tar.extract({',
    '                strip: 1,',
    '              }));',
  ].join('\n');

  try {
    writeFileSync(file, install);
    applyNodeGypTarBackport(file);
    const patched = readFileSync(file, 'utf8');
    expect(patched).toContain('await tar.extract({ file: tarPath });');
    expect(patched).toContain(
      'await pipeline(response.body, checksum,\n              (source) => tar.extract({\n                input: source,',
    );
    applyNodeGypTarBackport(file);
    expect(readFileSync(file, 'utf8')).toBe(patched);

    writeFileSync(file, 'different upstream implementation');
    expect(() => {
      applyNodeGypTarBackport(file);
    }).toThrow('Revisit the node-gyp tar backport');
    expect(readFileSync(file, 'utf8')).toBe('different upstream implementation');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
