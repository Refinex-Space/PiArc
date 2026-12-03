// The runner imports the same TypeScript gates that ship in Agent Host.
import { build } from 'esbuild';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot } from '../lib/repo.mjs';

const root = path.join(repoRoot, 'tmp');
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, 'prediction-eval-'));
try {
  const file = path.join(dir, 'runner.mjs');
  await build({
    absWorkingDir: repoRoot,
    entryPoints: ['scripts/dev/prediction-evaluation.ts'],
    bundle: true,
    packages: 'external',
    outfile: file,
    format: 'esm',
    platform: 'node',
    target: 'node24',
  });
  await import(pathToFileURL(file).href);
} finally {
  await rm(dir, { recursive: true, force: true });
}
