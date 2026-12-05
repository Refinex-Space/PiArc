// The edit benchmark (ADR-0146): builds piarc-edit's `edit-bridge`, bundles the TypeScript
// harness (`agent-host/src/bench/edit/`) and runs it with the remaining arguments.
//
//   node scripts/harness-eval/edit-bench.mjs --mode offline
//   node scripts/harness-eval/edit-bench.mjs --mode live --models zai:glm-5.3-flash \
//     --key-env Z_AI_API_KEY [--formats replace,anchored,patch] [--repeat 2]
//
// The live mode calls a paid provider: ask the user first (docs/engineering/testing.md section 8).
// Reports go to tmp/edit-bench/<time>/ unless --out says otherwise.
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { capture, isMain, isRecord, repoRoot, run } from '../lib/repo.mjs';

/** The path of the built `edit-bridge` example, from cargo's JSON messages. */
async function buildBridge() {
  const output = await capture('cargo', [
    'build',
    '-q',
    '-p',
    'piarc-edit',
    '--example',
    'edit-bridge',
    '--message-format',
    'json',
  ]);
  for (const line of output.split('\n')) {
    if (line.trim() === '') continue;
    const message = /** @type {unknown} */ (JSON.parse(line));
    if (
      isRecord(message) &&
      message.reason === 'compiler-artifact' &&
      isRecord(message.target) &&
      message.target.name === 'edit-bridge' &&
      typeof message.executable === 'string'
    ) {
      return message.executable;
    }
  }
  throw new Error('cargo did not report the edit-bridge executable');
}

/** Bundles the harness next to the repository's node_modules. */
async function bundle() {
  const dir = path.join(repoRoot, 'tmp', 'edit-bench');
  await mkdir(dir, { recursive: true });
  const outfile = path.join(dir, 'bench.mjs');
  await build({
    absWorkingDir: repoRoot,
    entryPoints: [path.join(repoRoot, 'agent-host', 'src', 'bench', 'edit', 'main.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22.19',
    packages: 'external',
    alias: { '@piarc/protocol': path.join(repoRoot, 'packages', 'protocol', 'src', 'index.ts') },
    logLevel: 'warning',
  });
  return outfile;
}

async function main() {
  const [bridge, bench] = await Promise.all([buildBridge(), bundle()]);
  const code = await run(process.execPath, [bench, '--bridge', bridge, ...process.argv.slice(2)]);
  process.exitCode = code;
}

if (isMain(import.meta.url)) {
  await main();
}
