// Build once and pass the actual Cargo artifact path to the Playwright workers. Starting a
// test's local provider must not wait on a build lock held by an unrelated Cargo invocation.
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { isRecord } from '../../../scripts/lib/repo.mjs';

const repoRoot = path.join(import.meta.dirname, '..', '..', '..');

export default async function globalSetup(): Promise<void> {
  // T43: the axe results of this run only, so the coverage test sees what this run checked.
  const task = process.env.PIARC_EVIDENCE_TASK ?? 'L4';
  rmSync(path.join(repoRoot, 'tmp', 'evidence', task, 'axe'), { recursive: true, force: true });
  const binary = 'piarc-mock-provider';
  const build = spawn(
    'cargo',
    [
      'build',
      '-q',
      '--locked',
      '-p',
      'piarc-testkit',
      '--bin',
      binary,
      '--message-format=json-render-diagnostics',
    ],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const closed = new Promise<number | null>((resolve, reject) => {
    build.once('error', reject);
    build.once('close', resolve);
  });
  let executable: string | undefined;
  const messages = async () => {
    for await (const line of createInterface({ input: build.stdout })) {
      const entry: unknown = JSON.parse(line);
      if (
        isRecord(entry) &&
        entry.reason === 'compiler-artifact' &&
        isRecord(entry.target) &&
        entry.target.name === binary &&
        typeof entry.executable === 'string'
      ) {
        executable = entry.executable;
      }
    }
  };
  const [code] = await Promise.all([closed, messages()]);
  if (code !== 0 || !executable) {
    throw new Error(`Cargo did not produce ${binary} (exit ${String(code)})`);
  }
  process.env.PIARC_L4_MOCK_EXECUTABLE = executable;
}
