// The node-options probe and its control preload a module through NODE_OPTIONS; the value must
// name that module on every platform, or the control cannot show the effect and the probe
// passes without testing anything.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { requireOption } from './check-release-runtime.mjs';

it('preloads a module whose path has spaces, CJK and Windows separators', () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'piarc release probes 探测 '));
  try {
    const loaded = path.join(work, 'loaded');
    const preload = path.join(work, 'pre load.cjs');
    writeFileSync(preload, `require('fs').writeFileSync(${JSON.stringify(loaded)}, 'x');\n`);
    execFileSync(process.execPath, ['-e', '0'], {
      env: { ...process.env, NODE_OPTIONS: requireOption(preload) },
      stdio: 'ignore',
    });
    expect(existsSync(loaded)).toBe(true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
