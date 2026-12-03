// Collect native Windows 11 evidence for the deferred Harness checks. Raw logs stay local.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { isMain, isRecord, readJsonFile, repoRoot, resolveBin } from '../../lib/repo.mjs';

const suites = [
  'w1-windows-shells',
  'r2-workflow',
  'h09-preparation',
  'h10-toolchain',
  'h11-toolchains',
  'h12-delivery',
  'browser-verification',
  't29-webfetch-proxy',
];
const cim = [
  '$os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop',
  '$cpu = Get-CimInstance Win32_Processor -ErrorAction Stop | Select-Object -First 1',
  '[pscustomobject]@{product=[int]$os.ProductType;build=[int]$os.BuildNumber;cpu=[int]$cpu.Architecture} | ConvertTo-Json -Compress',
].join('; ');

/** @param {unknown} info @param {string} driver */
export function nativeArchitecture(info, driver) {
  if (
    !isRecord(info) ||
    info.product !== 1 ||
    typeof info.build !== 'number' ||
    !Number.isInteger(info.build) ||
    info.build < 22000
  ) {
    throw new Error('Windows 11 client required');
  }
  const arch = info.cpu === 9 ? 'x64' : info.cpu === 12 ? 'arm64' : undefined;
  if (!arch || driver !== arch) throw new Error('Run Node natively on the target Windows CPU');
  return arch;
}

/** The two R2 tests write this only after repairing a real project and rerunning its original test.
 * @param {unknown} value @param {string} arch */
export function repairedWire(value, arch) {
  if (
    !isRecord(value) ||
    !isRecord(value.desktop) ||
    value.desktop.platform !== 'win32' ||
    value.desktop.architecture !== arch ||
    value.driverArchitecture !== arch ||
    value.projectExitBefore !== 1 ||
    value.projectExitAfter !== 0 ||
    value.originalTestPreserved !== true ||
    value.providerRequests !== 4 ||
    !['anthropic_messages', 'openai_chat_completions'].includes(String(value.wire))
  )
    return undefined;
  return String(value.wire);
}

function main() {
  if (process.platform !== 'win32')
    throw new Error('Run on the Windows 11 machine to collect evidence');
  const host = /** @type {unknown} */ (
    JSON.parse(
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cim], {
        encoding: 'utf8',
      }),
    )
  );
  const arch = nativeArchitecture(host, process.arch);
  const parent = path.join(repoRoot, 'tmp/evidence/harness');
  mkdirSync(parent, { recursive: true });
  const out = mkdtempSync(path.join(parent, 'windows-' + arch + '-'));
  const tag = path.relative(path.join(repoRoot, 'tmp/evidence'), out);
  const env = { ...process.env, PIARC_EVIDENCE_TASK: tag, PIARC_L4_PACKAGED_ARCH: arch };
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  /** @type {{id:string,exit:number|null,passed:number|null,status:string}[]} */
  const steps = [];
  const report = {
    commit,
    host,
    arch,
    node: process.version,
    steps,
    repairs: /** @type {string[]} */ ([]),
    status: 'in-progress',
  };
  const persist = () => {
    writeFileSync(path.join(out, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
  };
  persist();
  /** @param {string} id @param {string} exe @param {string[]} args @param {'cargo'|'desktop'|'build'} kind */
  function step(id, exe, args, kind) {
    const log = path.join(out, id + '.log');
    const fd = openSync(log, 'wx');
    let run;
    try {
      const environment =
        kind === 'desktop' ? { ...env, PIARC_EVIDENCE_TASK: path.join(tag, id) } : env;
      run = spawnSync(exe, args, { cwd: repoRoot, env: environment, stdio: ['ignore', fd, fd] });
    } finally {
      closeSync(fd);
    }
    const output = stripVTControlCharacters(readFileSync(log, 'utf8'));
    const matches =
      kind === 'cargo'
        ? [...output.matchAll(/test result: (?:ok|FAILED)\. (\d+) passed/gu)]
        : kind === 'desktop'
          ? [...output.matchAll(/^\s*(\d+) passed\b/gmu)]
          : [];
    const passed = kind === 'build' ? null : matches.reduce((n, m) => n + Number(m[1]), 0);
    const ok = !run.error && run.status === 0 && (passed === null || passed > 0);
    steps.push({ id, exit: run.status, passed, status: ok ? 'passed' : 'failed' });
    persist();
    console.log(id, steps.at(-1)?.status, kind === 'build' ? '' : String(passed) + ' passed');
    return ok;
  }
  try {
    console.log('Evidence:', out);
    const packaged = step(
      'package',
      process.execPath,
      ['scripts/dev/package-desktop.mjs', '--flavor', 'development', '--arch', arch],
      'build',
    );
    if (packaged) {
      step(
        'routes',
        'cargo',
        ['test', '--locked', '-p', 'piarc-core', '--test', 'harness_network_routes'],
        'cargo',
      );
      step(
        'recovery',
        'cargo',
        [
          'test',
          '--locked',
          '-p',
          'piarc-testkit',
          '--test',
          'sessions',
          'recovery::',
          '--',
          '--test-threads=1',
        ],
        'cargo',
      );
      step(
        'receipts',
        'cargo',
        [
          'test',
          '--locked',
          '-p',
          'piarc-testkit',
          '--test',
          'sessions',
          'verification::',
          '--',
          '--test-threads=1',
        ],
        'cargo',
      );
      for (const suite of suites) {
        step(
          suite,
          process.execPath,
          [
            resolveBin('@playwright/test', 'playwright'),
            'test',
            '-c',
            'apps/desktop/playwright.config.ts',
            suite,
            '--project',
            'packaged',
            '--reporter=list',
            '--retries=0',
            '--output',
            path.join(out, suite),
          ],
          'desktop',
        );
      }
      const root = path.join(out, 'r2-workflow');
      const outputs = existsSync(root)
        ? readdirSync(root, { recursive: true, encoding: 'utf8' })
        : [];
      for (const name of outputs.filter((p) => path.basename(p) === 'platform-workflow.json')) {
        const wire = repairedWire(readJsonFile(path.join(root, name)), arch);
        if (wire) report.repairs.push(wire);
      }
    }
  } catch (error) {
    report.status = 'failed';
    persist();
    throw error;
  }
  report.status =
    steps.every((s) => s.status === 'passed') && new Set(report.repairs).size === 2
      ? 'automated-checks-passed'
      : 'failed';
  persist();
  console.log('Windows Harness:', report.status, '—', out);
  if (report.status === 'failed') process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Windows qualification failed');
    process.exitCode = 1;
  }
}
