// A packaged Core/Agent Host probe on macOS. Start this script with the target architecture's
// Node. Electron UI timeouts are reported independently from this headless diagnostic.
import { fork } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitNullConfig, isMain, isRecord, readJsonFile, repoRoot } from '../../lib/repo.mjs';
import { fileHash, loadSuite, loadTask, sha } from '../fixtures.mjs';
import { gateway } from '../gateway.mjs';
import { finishTrial, regrade, save } from '../grade.mjs';
import { prepareWorkspace } from '../workspace.mjs';

const CANDIDATE = 'c2afadd2086ed7b2f3dfaf6747ec9ccc3d9b8e58';

/** Match the actual packaged Core, interpreter and loadable Host files before attributing a
 * new trial to the frozen candidate. An application rebuilt later can occupy the same path.
 * @param {string} binary @param {string} bundle @param {unknown} expected */
export function assertPinnedPackage(binary, bundle, expected) {
  /** @type {string[]} */ const files = [];
  function collect(/** @type {string} */ relative) {
    const item = path.join(bundle, relative);
    const stat = lstatSync(item);
    if (stat.isDirectory()) {
      for (const name of readdirSync(item)) collect(relative + '/' + name);
    } else if (stat.isFile()) files.push(relative);
    else throw new Error('unexpected-packaged-host-file');
  }
  for (const name of ['agent-host.mjs', 'bundle-files.json', 'chunks', 'node_modules', 'pi-assets'])
    collect(name);
  const result = {
    nativeModuleSha256: fileHash(binary),
    packagedHostNodeSha256: fileHash(path.join(bundle, 'node/bin/node')),
    agentHostPayloadSha256: sha(
      files
        .sort()
        .map((f) => f + ':' + fileHash(path.join(bundle, f)))
        .join('\n'),
    ),
  };
  if (!isRecord(expected) || Object.entries(result).some(([k, v]) => expected[k] !== v))
    throw new Error('candidate-package-mismatch');
  return result;
}

export async function probe() {
  if (process.platform !== 'darwin') throw new Error('macos-package-required');
  const resources = path.join(
    repoRoot,
    'apps/desktop/out/development',
    'PiArc-darwin-' + process.arch,
    'PiArc.app/Contents/Resources',
  );
  const binary = path.join(
    resources,
    'app.asar.unpacked/native',
    'piarc-core.darwin-' + process.arch + '.node',
  );
  const bundle = path.join(resources, 'agent-host'),
    node = path.join(bundle, 'node/bin/node');
  const index = readJsonFile(
    path.join(repoRoot, 'docs/research/harness-native-qualification-index.json'),
  );
  if (!isRecord(index) || index.candidateCommit !== CANDIDATE || !isRecord(index.platforms))
    throw new Error('missing-candidate-package-index');
  const platform =
    index.platforms[process.arch === 'arm64' ? 'nativeMacArm64' : 'translatedMacX64'];
  const identity = assertPinnedPackage(
    binary,
    bundle,
    isRecord(platform) ? platform.packageCoreAndHostProbe : null,
  );
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'piarc-platform-')));
  const home = path.join(temp, 'home'),
    tmp = path.join(temp, 'tmp');
  mkdirSync(home);
  mkdirSync(tmp);
  const root = path.join(repoRoot, 'tmp/evidence/harness/H15/platform');
  mkdirSync(root, { recursive: true });
  const output = mkdtempSync(path.join(root, process.arch + '-core-'));
  const suite = loadSuite(),
    entry = suite.tasks.find((t) => t.id === 'invoice-compat');
  if (!entry) throw new Error('missing-probe-task');
  const task = loadTask(entry),
    ws = await prepareWorkspace(task);
  const limits = {
    requestsPerTrial: 7,
    requestsTotal: 7,
    contextTokens: 65536,
    outputTokensPerRequest: 1024,
    totalTokens: 450000,
    trialSeconds: 120,
    batchSeconds: 150,
    maxSpendUsd: 0,
  };
  const controller = new AbortController(),
    start = Date.now();
  const provider = await gateway(
    {
      id: 'package',
      role: 'candidate',
      product: 'piarc',
      commit: CANDIDATE,
      cliVersion: null,
      provider: 'fixture',
      transport: 'scripted',
      model: 'package-test',
      snapshot: 'scripted-v1',
      effort: 'off',
      profile: 'isolated',
      script: 'exercise',
    },
    task.id,
    limits,
    { requests: 0, reservedTokens: 0, reservedUsd: 0 },
    null,
    controller,
  );
  const child = fork(path.join(import.meta.dirname, '../session-worker.mjs'), [], {
    execPath: node,
    execArgv: [],
    cwd: ws.cwd,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/bash',
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      LANG: 'en_US.UTF-8',
      PI_OFFLINE: '1',
      PIARC_TEST_MANAGED_ROOT: path.join(temp, 'admin'),
      NO_PROXY: '127.0.0.1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitNullConfig,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const state = {
    started: false,
    finished: false,
    observation: false,
    status: 'not-started',
    answer: '',
    asks: 0,
    actions: 0,
  };
  /** @type {NodeJS.Timeout|undefined} */ let forced;
  const timeout = setTimeout(() => {
    state.status = 'timed-out';
    controller.abort();
    if (child.connected)
      child.send({ op: 'stop' }, (error) => {
        if (error) state.observation = false;
      });
    forced = setTimeout(() => {
      child.kill('SIGKILL');
    }, 8000);
  }, limits.trialSeconds * 1000);
  try {
    await new Promise((resolve, reject) => {
      child.on('message', (msg) => {
        if (!isRecord(msg)) return;
        if (msg.op === 'started') state.started = true;
        if (msg.op === 'error')
          state.status =
            typeof msg.reason === 'string' && /^[a-z-]+$/u.test(msg.reason)
              ? msg.reason
              : 'product-error';
        if (msg.op === 'begin' && child.connected) child.send({ op: 'ack', id: msg.id, ok: false });
        if (msg.op === 'finished') {
          state.finished = true;
          state.observation = msg.observation === true;
          state.status = typeof msg.status === 'string' ? msg.status : 'unknown';
          state.answer = typeof msg.final === 'string' ? msg.final : '';
          state.asks = typeof msg.asks === 'number' ? msg.asks : 0;
          state.actions = typeof msg.actions === 'number' ? msg.actions : 0;
        }
      });
      child.once('error', reject);
      child.once('close', resolve);
      child.send({
        binary,
        bundle,
        work: temp,
        cwd: ws.cwd,
        root: ws.root,
        prompt: ws.prompt,
        url: provider.url,
        key: provider.key,
        model: 'package-test',
        effort: 'off',
        api: 'openai-completions',
        context: 65536,
        output: 1024,
        files: Object.keys(task.files),
        outputs: task.outputs,
        commands: {},
        origin: ws.origin,
        task: task.id,
      });
    });
    const native = finishTrial(
      suite,
      entry,
      output,
      ws.initialSha256,
      ws.capture(state.answer, state.observation ? [] : null),
      {
        productCommit: CANDIDATE,
        runType: 'product',
        control: 'candidate',
        endReason: state.status === 'completed' ? 'completed' : 'interrupted',
      },
    );
    const checked = regrade(suite, path.join(output, 'trial-manifest.json'));
    const result = {
      platform: process.platform,
      processArchitecture: process.arch,
      driverNode: process.version,
      ...identity,
      productCommit: CANDIDATE,
      provider: 'scripted-loopback',
      requests: provider.usage.main.requests,
      started: state.started,
      finished: state.finished,
      status: state.status,
      actions: state.actions,
      asks: state.asks,
      verdict: native.verdict,
      independentVerdict: checked.verdict,
      assertions: checked.assertions.length,
      elapsedMs: Date.now() - start,
    };
    save(path.join(output, 'package-session.json'), result);
    console.log(path.relative(repoRoot, output), JSON.stringify(result));
    return (
      state.started &&
      state.finished &&
      state.status === 'completed' &&
      checked.verdict === 'pass' &&
      checked.assertions.length === 7
    );
  } finally {
    clearTimeout(timeout);
    clearTimeout(forced);
    await provider.close();
    await ws.close();
    rmSync(temp, { recursive: true, force: true });
  }
}
if (isMain(import.meta.url)) {
  try {
    if (!(await probe())) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'platform-diagnostic-failed');
    process.exitCode = 1;
  }
}
