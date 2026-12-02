import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const oldCall = '              tar.extract({\n                strip: 1,';
const newCall =
  '              (source) => tar.extract({\n                input: source,\n                strip: 1,';

// Backport the download path from https://github.com/nodejs/node-gyp/pull/3396
// while Electron Rebuild depends on node-gyp 12. Keep its checksum transform in the pipeline.
/** @param {string} [installFile] */
export function applyNodeGypTarBackport(installFile) {
  const rebuildRequire = createRequire(require.resolve('@electron/rebuild'));
  const file = installFile ?? rebuildRequire.resolve('node-gyp/lib/install.js');
  const source = readFileSync(file, 'utf8');
  if (source.includes(newCall) && !source.includes(oldCall)) return;
  const pieces = source.split(oldCall);
  if (pieces.length !== 2 || source.includes(newCall)) {
    throw new Error('Revisit the node-gyp tar backport after the build dependency update');
  }

  const staging = mkdtempSync(path.join(path.dirname(file), '.piarc-node-gyp-'));
  try {
    const patched = path.join(staging, 'install.js');
    writeFileSync(patched, pieces.join(newCall));
    renameSync(patched, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
