import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { packagedExecutable } from './app.js';

afterEach(() => vi.unstubAllEnvs());

it('lets a native test driver select the other packaged architecture', () => {
  const target = process.arch === 'arm64' ? 'x64' : 'arm64';
  vi.stubEnv('PIARC_L4_PACKAGED_ARCH', target);
  expect(packagedExecutable('darwin')).toContain(
    path.join('development', `PiArc-darwin-${target}`),
  );
  expect(packagedExecutable('darwin', process.arch)).toContain(`PiArc-darwin-${process.arch}`);
});

it('rejects an unsupported packaged architecture before launching Electron', () => {
  vi.stubEnv('PIARC_L4_PACKAGED_ARCH', '../other');
  expect(() => packagedExecutable('darwin')).toThrow('PIARC_L4_PACKAGED_ARCH');
});
