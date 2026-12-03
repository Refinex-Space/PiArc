// Helpers for the L4 tests of the packaged app's Agent Host (agent-host.e2e.ts,
// agent-host-kill.e2e.ts).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';

const repoRoot = path.join(import.meta.dirname, '..', '..', '..');

export interface MockProcess {
  baseUrl: string;
  stop: () => void;
}

/** Starts the exact provider built for this run. Standalone benchmarks build it on demand. */
export async function startMock(scenario: string): Promise<MockProcess> {
  const binary = process.env.PIARC_L4_MOCK_EXECUTABLE;
  const args = ['--port', '0', '--scenarios', scenario];
  const child = spawn(
    binary ?? 'cargo',
    binary
      ? args
      : [
          'run',
          '-q',
          '--locked',
          '-p',
          'piarc-testkit',
          '--bin',
          'piarc-mock-provider',
          '--',
          ...args,
        ],
    { cwd: repoRoot, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const lines = createInterface({ input: child.stdout });
  const first = await new Promise<string>((resolve, reject) => {
    lines.once('line', resolve);
    child.once('error', reject);
    child.once('exit', (code) => {
      reject(new Error(`piarc-mock-provider exited with ${String(code)}`));
    });
  });
  lines.close();
  return {
    baseUrl: `http://127.0.0.1:${first.trim()}`,
    stop: () => child.stdin.end(),
  };
}
