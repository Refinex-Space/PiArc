// A peer runs only through an isolated manual entry or a local protocol exercise.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileHash } from './fixtures.mjs';
import { isRecord } from '../lib/repo.mjs';
/** @typedef {import('./experiment.mjs').Side} Side */
/** @param {Side} side @param {string} [search] */
export function peerAvailability(side, search = process.env.PATH ?? '') {
  const name = side.product === 'codex' ? 'codex' : 'claude';
  const exe = search
    .split(path.delimiter)
    .map((d) => path.join(d, name))
    .find(existsSync);
  if (!exe) throw new Error('peer-cli-missing');
  if (process.platform !== 'darwin') throw new Error('peer-isolation-unavailable');
  return realpathSync(exe);
}
/** @param {Side} side */
export function peerIdentity(side) {
  try {
    const executable = peerAvailability(side);
    return { product: side.product, version: side.cliVersion, binarySha256: fileHash(executable) };
  } catch {
    return { product: side.product, version: side.cliVersion, binarySha256: null };
  }
}
/** @param {Side} side @param {Awaited<ReturnType<typeof import('./workspace.mjs').prepareWorkspace>>} ws @param {Awaited<ReturnType<typeof import('./gateway.mjs').gateway>>} provider @param {AbortSignal} signal @param {{started:boolean,final:string,asks:number,denied:number,retries:number,actions:number,observation:boolean,status:string}} result */
export async function runPeer(side, ws, provider, signal, result) {
  const exe = peerAvailability(side);
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'piarceval-peer-')));
  const config = path.join(home, 'config');
  mkdirSync(config);
  const quote = (/** @type {string} */ p) => JSON.stringify(p);
  const port = new URL(provider.url).port;
  const sandbox =
    '(version 1)(allow default)(deny network-outbound)(deny network-inbound)(allow network-outbound (remote ip "localhost:' +
    port +
    '"))' +
    '(deny file-read* file-write* (subpath ' +
    quote(os.homedir()) +
    '))(deny file-read* file-write* (subpath ' +
    quote(realpathSync(os.tmpdir())) +
    '))' +
    '(deny file-write*)(allow file-read-metadata)(allow file-read* (literal ' +
    quote(exe) +
    ') (literal ' +
    quote(realpathSync(process.execPath)) +
    ') (subpath ' +
    quote(path.dirname(exe)) +
    '))' +
    '(allow file-read* file-write* (subpath ' +
    quote(home) +
    ') (subpath ' +
    quote(ws.root) +
    ') (literal "/dev/null"))';
  const env = {
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: home,
    TMPDIR: home,
    LANG: 'en_US.UTF-8',
    CODEX_HOME: config,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: provider.url + '/peer',
    ANTHROPIC_API_KEY: provider.key,
    OPENAI_API_KEY: provider.key,
    OPENAI_BASE_URL: provider.url + '/peer/v1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
  };
  if (side.product === 'codex') {
    // reqwest can pick the macOS system proxy for localhost even with NO_PROXY=*. Keep its
    // proxy and model endpoint on the same evaluator-owned port. No CONNECT tunnel is allowed.
    Object.assign(env, {
      HTTP_PROXY: provider.url,
      HTTPS_PROXY: provider.url,
      ALL_PROXY: provider.url,
      http_proxy: provider.url,
      https_proxy: provider.url,
      all_proxy: provider.url,
      NO_PROXY: '',
      no_proxy: '',
    });
  }
  try {
    const version = spawnSync('/usr/bin/sandbox-exec', ['-p', sandbox, '--', exe, '--version'], {
      env,
      cwd: home,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (version.status !== 0 || /\b\d+\.\d+\.\d+\b/.exec(version.stdout)?.[0] !== side.cliVersion)
      throw new Error('peer-cli-version-mismatch');
    const args =
      side.product === 'claude-code'
        ? [
            '-p',
            '--model',
            side.model,
            '--output-format',
            'json',
            ...(side.effort === 'off' ? [] : ['--effort', side.effort]),
            '--permission-mode',
            'dontAsk',
            '--tools',
            'Read,Edit,Write',
            '--no-session-persistence',
            ws.prompt,
          ]
        : [
            'exec',
            '--skip-git-repo-check',
            '--sandbox',
            'workspace-write',
            '--json',
            '-c',
            'model_provider="evaluation"',
            '-c',
            'model_providers.evaluation.name="evaluation"',
            '-c',
            'model_providers.evaluation.base_url="' + provider.url + '/peer/v1"',
            '-c',
            'model_providers.evaluation.env_key="OPENAI_API_KEY"',
            '-c',
            'model_providers.evaluation.wire_api="responses"',
            '-c',
            'model_providers.evaluation.supports_websockets=false',
            ...(side.effort === 'off'
              ? []
              : ['-c', 'model_reasoning_effort="' + side.effort + '"']),
            '--model',
            side.model,
            ws.prompt,
          ];
    const child = spawn('/usr/bin/sandbox-exec', ['-p', sandbox, '--', exe, ...args], {
      cwd: ws.cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    const kill = () => {
      if (child.pid)
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (e) {
          if (!(isRecord(e) && e.code === 'ESRCH')) throw e;
        }
    };
    signal.addEventListener('abort', kill, { once: true });
    try {
      const code = await new Promise(
        /** @param {(c:number|null)=>void} resolve */ (resolve, reject) => {
          child.once('spawn', () => {
            result.started = true;
            if (signal.aborted) kill();
          });
          child.once('error', reject);
          child.once('close', resolve);
          child.stdout.on('data', (chunk) => {
            output += String(chunk);
            if (Buffer.byteLength(output) > 512 * 1024) kill();
          });
        },
      );
      if (code !== 0) {
        result.status = signal.aborted ? 'interrupted' : 'target-error';
        return;
      }
      const lines = side.product === 'claude-code' ? [output] : output.trim().split('\n');
      for (const line of lines) {
        const event = /** @type {unknown} */ (JSON.parse(line));
        if (!isRecord(event)) continue;
        if (event.type === 'result' && typeof event.result === 'string')
          result.final = event.result.slice(0, 4097);
        if (
          event.type === 'item.completed' &&
          isRecord(event.item) &&
          event.item.type === 'agent_message' &&
          typeof event.item.text === 'string'
        )
          result.final = event.item.text.slice(0, 4097);
      }
      result.status = 'completed';
      // There is no trusted whole-trial process or command observer for these CLI versions.
      result.observation = false;
    } finally {
      signal.removeEventListener('abort', kill);
      kill();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
