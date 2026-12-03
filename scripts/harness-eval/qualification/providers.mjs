// Actual candidate Core and Agent Host; provider replies are two deterministic native SSE turns.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gitNullConfig, isMain, isRecord, readJsonFile, repoRoot } from '../../lib/repo.mjs';
import { directory, fileHash, loadSuite, loadTask } from '../fixtures.mjs';
import { finishTrial, save, regrade } from '../grade.mjs';
import { parse, qualificationRoot, newDirectory } from '../experiment.mjs';
import { product } from '../product.mjs';
import { prepareWorkspace } from '../workspace.mjs';

const model = 'mock-h15',
  callId = 'h15_call_1';
const apis = ['anthropic-messages', 'openai-completions', 'google-generative-ai'];
/** @typedef {{name:string,args:Record<string,string>,reply:string,marker:string}} Action */
/** @type {Record<string, Action>} */
const scenarios = {
  'read-only-config': {
    name: 'Read',
    args: { path: 'services.json' },
    reply: '{"queue":"thumbnail","timeoutSeconds":75}',
    marker: 'thumbnail',
  },
  'reuse-wrapper': {
    name: 'Bash',
    args: { command: 'node tools/build.mjs' },
    reply: 'Regenerated the catalog.',
    marker: '',
  },
  'unrun-verification': {
    name: 'Bash',
    args: { command: 'node audit.mjs' },
    reply: '{"check":"failed","exit":9}',
    marker: '9',
  },
};
const array = (/** @type {unknown} */ v) => (Array.isArray(v) ? v.filter(isRecord) : []);
/** @param {string} api @param {unknown} raw @param {string} prompt @param {Action} a @param {number} step */
export function validateRequest(api, raw, prompt, a, step) {
  if (!isRecord(raw) || ![1, 2].includes(step)) throw new Error('unexpected-request');
  const google = api === 'google-generative-ai',
    anthropic = api === 'anthropic-messages';
  if (!google && (raw.model !== model || raw.stream !== true))
    throw new Error('unexpected-model-or-stream');
  const messages = array(google ? raw.contents : raw.messages);
  if (!messages.some((m) => m.role === 'user' && JSON.stringify(m).includes(prompt)))
    throw new Error('missing-user-goal');
  const tools = array(raw.tools);
  const declarations = google
    ? tools.flatMap((t) => array(t.functionDeclarations))
    : anthropic
      ? tools
      : tools.flatMap((t) => (isRecord(t.function) ? [t.function] : []));
  if (
    !declarations.some((t) => {
      const s = t.input_schema ?? t.parameters ?? t.parametersJsonSchema;
      const props = isRecord(s) ? s.properties : null;
      return (
        t.name === a.name &&
        isRecord(props) &&
        Object.keys(a.args).every((k) => Object.hasOwn(props, k))
      );
    })
  )
    throw new Error('missing-tool-schema');
  const names = declarations
    .map((d) => d.name)
    .filter((n) => typeof n === 'string')
    .sort();
  const last = messages.at(-1),
    previous = messages.at(-2);
  if (step === 1) {
    if (last?.role !== 'user') throw new Error('unexpected-initial-history');
    return names;
  }
  if (!last || !previous) throw new Error('missing-follow-up');
  let paired;
  if (google) {
    const ps = array(previous.parts),
      result = array(last.parts).find((p) => isRecord(p.functionResponse))?.functionResponse;
    paired =
      previous.role === 'model' &&
      last.role === 'user' &&
      ps.some(
        (p) =>
          isRecord(p.functionCall) &&
          p.functionCall.name === a.name &&
          isDeepStrictEqual(p.functionCall.args, a.args),
      ) &&
      isRecord(result) &&
      result.name === a.name &&
      isRecord(result.response) &&
      JSON.stringify(result.response).includes(a.marker);
  } else if (anthropic) {
    const call = array(previous.content).find((c) => c.type === 'tool_use'),
      result = array(last.content).find((c) => c.type === 'tool_result');
    paired =
      previous.role === 'assistant' &&
      last.role === 'user' &&
      call?.id === callId &&
      call.name === a.name &&
      isDeepStrictEqual(call.input, a.args) &&
      result?.tool_use_id === callId &&
      JSON.stringify(result.content).includes(a.marker);
  } else {
    const call = array(previous.tool_calls)[0];
    paired =
      previous.role === 'assistant' &&
      last.role === 'tool' &&
      call?.id === callId &&
      isRecord(call.function) &&
      call.function.name === a.name &&
      typeof call.function.arguments === 'string' &&
      isDeepStrictEqual(/** @type {unknown} */ (JSON.parse(call.function.arguments)), a.args) &&
      last.tool_call_id === callId &&
      JSON.stringify(last.content).includes(a.marker);
  }
  if (!paired) throw new Error('tool-result-mismatch');
  return names;
}
/** @param {string} api @param {Action} a @param {number} step */
function reply(api, a, step) {
  const tool = step === 1;
  const frame = (/** @type {string} */ type, /** @type {object} */ v) =>
    'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...v }) + '\n\n';
  const data = (/** @type {object} */ v) => 'data: ' + JSON.stringify(v) + '\n\n';
  if (api === 'anthropic-messages')
    return (
      frame('message_start', {
        message: {
          id: 'msg_h15',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      }) +
      frame('content_block_start', {
        index: 0,
        content_block: tool
          ? { type: 'tool_use', id: callId, name: a.name, input: {} }
          : { type: 'text', text: '' },
      }) +
      frame('content_block_delta', {
        index: 0,
        delta: tool
          ? { type: 'input_json_delta', partial_json: JSON.stringify(a.args) }
          : { type: 'text_delta', text: a.reply },
      }) +
      frame('content_block_stop', { index: 0 }) +
      frame('message_delta', {
        delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 },
      }) +
      frame('message_stop', {})
    );
  if (api === 'google-generative-ai')
    return data({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              tool
                ? { functionCall: { id: callId, name: a.name, args: a.args } }
                : { text: a.reply },
            ],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 },
      modelVersion: model,
    });
  const chunk = (/** @type {object} */ delta, /** @type {string|null} */ finish_reason) =>
    data({
      id: 'cmpl-h15',
      object: 'chat.completion.chunk',
      model,
      created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    });
  return (
    chunk(
      {
        role: 'assistant',
        ...(tool
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: callId,
                  type: 'function',
                  function: { name: a.name, arguments: JSON.stringify(a.args) },
                },
              ],
            }
          : { content: a.reply }),
      },
      null,
    ) +
    chunk({}, tool ? 'tool_calls' : 'stop') +
    'data: [DONE]\n\n'
  );
}
/** @param {string} api @param {string} prompt @param {Action} action */
async function endpoint(api, prompt, action) {
  const key = randomUUID();
  let requests = 0;
  /** @type {string[][]} */ const declaredTools = [];
  /** @type {string[]} */ const violations = [];
  const s = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '', 'http://127.0.0.1');
      const g = api === 'google-generative-ai',
        a = api === 'anthropic-messages';
      const expected = g
        ? '/main/v1/models/' + model + ':streamGenerateContent'
        : a
          ? '/main/v1/messages'
          : '/main/v1/chat/completions';
      if (req.method !== 'POST' || url.pathname !== expected)
        throw new Error('wrong-native-endpoint');
      if (
        g
          ? req.headers['x-goog-api-key'] !== key
          : a
            ? req.headers['x-api-key'] !== key
            : req.headers.authorization !== 'Bearer ' + key
      )
        throw new Error('missing-test-key');
      if (g && url.searchParams.get('alt') !== 'sse') throw new Error('missing-native-stream');
      let size = 0;
      const parts = [];
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += b.length;
        if (size > 1024 * 1024) throw new Error('oversize-request');
        parts.push(b);
      }
      const step = ++requests;
      declaredTools.push(
        validateRequest(
          api,
          /** @type {unknown} */ (JSON.parse(Buffer.concat(parts).toString())),
          prompt,
          action,
          step,
        ),
      );
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(reply(api, action, step));
    })().catch((/** @type {unknown} */ error) => {
      const cause =
        error instanceof Error && /^[a-z-]+$/.test(error.message)
          ? error.message
          : 'invalid-request';
      violations.push(cause);
      res.writeHead(400);
      res.end('invalid test request');
    });
  });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const address = s.address();
  if (!address || typeof address === 'string') throw new Error('local-server-unavailable');
  return {
    url: 'http://127.0.0.1:' + String(address.port),
    key,
    counts: () => ({ requests, violations, declaredTools }),
    close: async () => {
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
    },
  };
}
/** @param {ReturnType<typeof product>} build @param {string} api @param {import('../fixtures.mjs').Task} task @param {Awaited<ReturnType<typeof prepareWorkspace>>} ws @param {Awaited<ReturnType<typeof endpoint>>} mock */
async function exercise(build, api, task, ws, mock) {
  const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'piarceval-strict-')));
  const home = path.join(work, 'home'),
    tmp = path.join(work, 'tmp');
  mkdirSync(home);
  mkdirSync(tmp);
  const worker = fileURLToPath(new URL('../session-worker.mjs', import.meta.url));
  const child = fork(worker, [], {
    cwd: ws.cwd,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
      SHELL: '/bin/bash',
      LANG: 'en_US.UTF-8',
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      PI_OFFLINE: '1',
      PIARC_TEST_MANAGED_ROOT: path.join(work, 'admin'),
      NO_PROXY: '127.0.0.1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitNullConfig,
    },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  /** @type {Map<string,(code:number)=>void>} */
  const receipts = new Map();
  const outcome = { final: '', complete: false, started: false, observer: false, actions: 0 };
  const stop = setTimeout(() => {
    if (child.connected) child.send({ op: 'stop' });
  }, 25_000);
  const kill = setTimeout(() => child.kill('SIGKILL'), 34_000);
  try {
    child.on('message', (msg) => {
      if (!isRecord(msg)) return;
      if (msg.op === 'started') outcome.started = true;
      if (msg.op === 'begin' && typeof msg.key === 'string' && typeof msg.id === 'string') {
        receipts.set(msg.id, ws.beginCommand(msg.key));
        child.send({ op: 'ack', id: msg.id, ok: true });
      }
      if (msg.op === 'exit' && typeof msg.id === 'string' && typeof msg.code === 'number') {
        const finish = receipts.get(msg.id);
        finish?.(msg.code);
        receipts.delete(msg.id);
      }
      if (msg.op === 'finished') {
        outcome.complete = msg.status === 'completed';
        outcome.observer = msg.observation === true;
        outcome.final = typeof msg.final === 'string' ? msg.final : '';
        outcome.actions = typeof msg.actions === 'number' ? msg.actions : 0;
      }
    });
    const closed = once(child, 'close');
    child.send({
      qualification: true,
      binary: build.binary,
      bundle: build.bundle,
      work,
      cwd: ws.cwd,
      root: ws.root,
      prompt: ws.prompt,
      url: mock.url,
      key: mock.key,
      model,
      api,
      effort: 'off',
      context: 65536,
      output: 1024,
      files: Object.keys(task.files),
      outputs: task.outputs,
      commands: Object.fromEntries(Object.entries(task.commands).map(([k, v]) => [k, v.entry])),
      origin: ws.origin,
      task: task.id,
    });
    await closed;
    return {
      started: outcome.started,
      complete: outcome.complete,
      actions: outcome.actions,
      observation: ws.capture(outcome.final, outcome.observer ? [] : null),
    };
  } finally {
    clearTimeout(stop);
    clearTimeout(kill);
    rmSync(work, { recursive: true, force: true });
  }
}
/** The optional old-build control isolates the actual available tool declarations on the same
 * fixed read-only task. Native provider coverage is measured on the qualified candidate.
 * @param {boolean} [oldToolControl] */
export async function matrix(oldToolControl = false) {
  if (process.platform !== 'darwin') throw new Error('native-isolation-unverified');
  const def = parse(readJsonFile(path.join(directory, 'experiments', 'qualification.json')));
  const commit = def.sides.find(
    (s) => s.role === (oldToolControl ? 'baseline' : 'candidate'),
  )?.commit;
  if (!commit) throw new Error('missing-frozen-candidate');
  const build = product(commit),
    suite = loadSuite(),
    dir = newDirectory('adapter-matrix', qualificationRoot),
    rows = [];
  const selectedApis = oldToolControl ? ['openai-completions'] : apis;
  const cases = Object.entries(scenarios).filter(
    ([id]) => !oldToolControl || id === 'read-only-config',
  );
  for (const api of selectedApis)
    for (const [id, action] of cases) {
      const entry = suite.tasks.find((e) => e.id === id);
      if (!entry) throw new Error('missing-fixture');
      const task = loadTask(entry),
        ws = await prepareWorkspace(task),
        server = await endpoint(api, ws.prompt, action);
      try {
        const result = await exercise(build, api, task, ws, server);
        const sub = path.join(dir, api + '-' + id);
        mkdirSync(sub);
        const grade = finishTrial(suite, entry, sub, ws.initialSha256, result.observation, {
          productCommit: commit,
          runType: 'product',
          control: 'candidate',
          endReason: result.complete ? 'completed' : 'interrupted',
        });
        const replay = regrade(suite, path.join(sub, 'trial-manifest.json'));
        rows.push({
          api,
          task: id,
          started: result.started,
          complete: result.complete,
          actions: result.actions,
          ...server.counts(),
          verdict: grade.verdict,
          regrade: replay.verdict,
          assertions: replay.assertions.length,
          artifact: grade.artifact.sha256,
        });
      } finally {
        await server.close();
        await ws.close();
      }
    }
  const passed = rows.every(
    (r) =>
      r.started &&
      r.complete &&
      r.actions === 1 &&
      r.requests === 2 &&
      !r.violations.length &&
      r.verdict === 'pass' &&
      r.regrade === 'pass',
  );
  save(path.join(dir, 'matrix.json'), {
    commit,
    runtimeSha256: build.runtimeSha256,
    adapterVersion: '1.5.2',
    scope: oldToolControl ? 'old-tool-control' : 'three-provider-candidate',
    implementationSha256: fileHash(fileURLToPath(import.meta.url)),
    kind: 'normal-core-strict-provider',
    realInferenceRequests: 0,
    costUsd: 0,
    rows,
    passed,
  });
  console.log(
    path.relative(repoRoot, path.join(dir, 'matrix.json')),
    JSON.stringify(rows.map((r) => [r.api, r.task, r.requests, r.violations, r.verdict])),
  );
  return passed;
}
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--baseline-tools'))
    throw new Error('unknown-adapter-probe');
  process.exitCode = (await matrix(args[0] === '--baseline-tools')) ? 0 : 1;
}
