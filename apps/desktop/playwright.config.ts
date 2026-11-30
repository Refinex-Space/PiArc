// L4 tests (docs/engineering/testing.md, L4). Two projects drive the same tests against the
// two forms of the app: `dev` runs the Electron binary from node_modules on the production
// bundle in .vite/, `packaged` runs the development-flavor package in out/development/.
// Both need `npm run package:desktop -- --flavor development` first.
//
// Screenshots, app logs and failure traces go to tmp/evidence/<task>/l4/ (not committed);
// set PIARC_EVIDENCE_TASK to the task id, for example T03.
//
// PIARC_L4_SET=smoke selects the pull request's L4 (docs/engineering/testing.md section 2.1,
// ADR-0112): the Electron security boundary and the core session flow, run in the dev form. The
// whole suite in both forms runs in the Nightly workflow and before a release.
import path from 'node:path';

import { defineConfig } from '@playwright/test';

const evidenceTask = process.env.PIARC_EVIDENCE_TASK ?? 'L4';
const evidenceDir = path.join(import.meta.dirname, '..', '..', 'tmp', 'evidence', evidenceTask);

/**
 * The smoke set: what a broken build or a security regression would break first. The security
 * specs are the Electron-layer countermeasures of tests/security/threats.yaml; the rest open the
 * app, start and run a session, answer an approval and carry Core's events.
 */
const SMOKE = [
  // Launch, the single instance and the session flow.
  'smoke.e2e.ts',
  'app-instance.e2e.ts',
  't18-sessions.e2e.ts',
  't18-trust.e2e.ts',
  't20-approvals.e2e.ts',
  'core-events.e2e.ts',
  'ipc-errors.e2e.ts',
  // The security boundary (architecture section 10.3).
  'preload.e2e.ts',
  'csp.e2e.ts',
  'navigation.e2e.ts',
  'external-links.e2e.ts',
  'permissions.e2e.ts',
  'transcript-security.e2e.ts',
  't45-xss.e2e.ts',
  't45-ipc-hardening.e2e.ts',
];

export default defineConfig<{ appForm: 'dev' | 'packaged' }>({
  testDir: 'e2e',
  testMatch: process.env.PIARC_L4_SET === 'smoke' ? SMOKE : '**/*.e2e.ts',
  // Builds the mock provider the tests start, so no test pays for that build.
  globalSetup: './e2e/global-setup.ts',
  outputDir: path.join(evidenceDir, 'l4'),
  // One app at a time: tests launch real windows and the single-instance test owns the lock.
  workers: 1,
  fullyParallel: false,
  forbidOnly: process.env.CI !== undefined,
  // CI runners are shared and slow at times: a test that fails once there runs again (up to
  // twice) and is reported as flaky instead of failing the shard. Locally a failure stays a
  // failure, so new flakiness is seen where it is written.
  retries: process.env.CI !== undefined ? 2 : 0,
  timeout: 60_000,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
  projects: [
    // agent-host.e2e.ts and agent-host-kill.e2e.ts need Resources/agent-host/, which only the
    // packaged app has;
    // notification.e2e.ts is about PiArc's own (ad-hoc) signature, not Electron's.
    {
      name: 'dev',
      use: { appForm: 'dev' },
      testIgnore: ['agent-host.e2e.ts', 'agent-host-kill.e2e.ts', 'notification.e2e.ts'],
    },
    { name: 'packaged', use: { appForm: 'packaged' } },
  ],
});
