import electron from 'electron/package.json' with { type: 'json' };
import checksums from 'electron/checksums.json' with { type: 'json' };
import { expect, it } from 'vitest';
import config from '../forge.config.js';

it('validates every desktop ZIP with the checksum shipped by the pinned Electron package', () => {
  const digests = new Map(Object.entries(checksums));
  for (const platform of ['darwin', 'win32']) {
    for (const arch of ['arm64', 'x64']) {
      const name = `electron-v${electron.version}-${platform}-${arch}.zip`;
      expect(digests.get(name)).toMatch(/^[0-9a-f]{64}$/u);
      expect(config.packagerConfig?.download?.checksums?.[name]).toBe(digests.get(name));
    }
  }
});
