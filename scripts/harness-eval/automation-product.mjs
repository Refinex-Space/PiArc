// Real local product probe; telemetry contains only structured tool names and effects.
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRecord } from '../lib/repo.mjs';
const repo = path.resolve(import.meta.dirname, '../..'),
  model = process.argv[2];
if (!model || !/^[a-z0-9.:-]{1,80}$/iu.test(model))
  throw new Error('Supply a local Ollama model name');
const intent = process.argv[3] ?? 'list';
if (!['list', 'create', 'update'].includes(intent)) throw Error('Expected list, create or update');
const work = await realpath(await mkdtemp(path.join(tmpdir(), 'piarc-automation-local-')));
const data = path.join(work, 'data'),
  project = path.join(work, 'fixture'),
  bundle = path.join(repo, 'agent-host', 'dist', 'bundle');
const binary =
  process.platform === 'win32'
    ? 'piarc-core.win32-' + process.arch + '-msvc.node'
    : 'piarc-core.' + process.platform + '-' + process.arch + '.node';
const addon = /** @type {unknown} */ (
  createRequire(import.meta.url)(path.join(repo, 'target', 'piarc-core', 'development', binary))
);
if (!isRecord(addon) || !('CoreRuntime' in addon)) throw Error('Missing CoreRuntime');
const native =
  /** @type {typeof import('../../apps/desktop/src/main/core/native/piarc-core.testing.js')} */ (
    addon
  );
/** @type {{tool:string,action:unknown,status:unknown,id:unknown}[]} */ const calls = [];
const done = /** @type {PromiseWithResolvers<string>} */ (Promise.withResolvers());
/** @type {InstanceType<typeof native.CoreRuntime>|undefined} */ let core;
/** @type {NodeJS.Timeout|undefined} */ let timer;
let session = '';
try {
  await mkdir(path.join(data, 'pi'), { recursive: true });
  await mkdir(project);
  await writeFile(
    path.join(data, 'pi', 'models.json'),
    JSON.stringify({
      providers: {
        'local-eval': {
          baseUrl: 'http://127.0.0.1:11434/v1',
          api: 'openai-completions',
          apiKey: 'local-fixture',
          models: [
            {
              id: model,
              name: model,
              input: ['text'],
              reasoning: false,
              contextWindow: 32768,
              maxTokens: 768,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
  await writeFile(
    path.join(data, 'settings.json'),
    JSON.stringify({
      promptPredictions: false,
      permissions: {
        deny: [
          'Bash',
          'Write',
          'Edit',
          'Agent',
          'Computer',
          'Environment',
          'WebFetch',
          'WebSearch',
        ],
      },
    }),
  );
  core = native.CoreRuntime.createForTests(
    {
      dataDir: data,
      cacheDir: path.join(work, 'cache'),
      agentHost: {
        node: process.execPath,
        bundle: path.join(bundle, 'agent-host.mjs'),
        piPackageDir: path.join(bundle, 'pi-assets'),
      },
    },
    (batches) => {
      for (const b of batches) {
        if (!session || b.route !== 'session/' + session) continue;
        const events = /** @type {unknown} */ (JSON.parse(new TextDecoder().decode(b.payload)));
        if (!Array.isArray(events)) continue;
        for (const e of events) {
          if (!isRecord(e) || !isRecord(e.params)) continue;
          const item = e.params.item;
          if (e.method === 'item/completed' && isRecord(item) && typeof item.tool === 'string')
            calls.push({
              tool: item.tool,
              id: item.itemId,
              action: isRecord(item.arguments) ? item.arguments.action : null,
              status: item.status,
            });
          if (e.method === 'turn/completed' && typeof e.params.status === 'string')
            done.resolve(e.params.status);
        }
      }
    },
  );
  await core.openWorkspace(project);
  const trust = /** @type {unknown} */ (JSON.parse(await core.projectTrust(project)));
  if (!isRecord(trust) || typeof trust.version !== 'string') throw new Error('missing trust view');
  await core.decideProjectTrust(project, true, trust.version);
  const spec = {
    workspace: project,
    title: 'Local tool discovery sample',
    prompt: 'Read the fixture project.',
    schedule: { start: '2099-01-05T09:00', timezone: 'Asia/Shanghai', trigger: { kind: 'once' } },
    target: { kind: 'standalone', worktree: false },
    end: {},
    budget: { requests: 1, toolCalls: 2, timeoutMinutes: 1 },
    permission: 'readOnly',
    misfire: 'skip',
    overlap: 'skip',
    notify: 'silent',
  };
  await core.automationRequest(
    JSON.stringify({ action: 'create', requestId: 'local-fixture-1', spec }),
  );
  const opened = /** @type {unknown} */ (
    JSON.parse(await core.createSession(project, { model: { provider: 'local-eval', id: model } }))
  );
  if (!isRecord(opened) || typeof opened.sessionId !== 'string') throw new Error('missing session');
  session = opened.sessionId;
  const start = Date.now();
  timer = setTimeout(() => {
    done.resolve('deadline');
  }, 120000);
  const prompt =
    intent === 'create'
      ? 'Schedule a second task named Weekly local check. Read the fixture project every weekday at 09:00 in Asia/Shanghai starting 2099-01-05. Create the proposal now.'
      : intent === 'update'
        ? 'Look up the existing task named Local tool discovery sample and propose changing only its name to Renamed local check.'
        : 'Which scheduled tasks exist in this workspace? Look up the current records and report the task title.';
  await core.prompt(session, prompt);
  const status = await done.promise;
  clearTimeout(timer);
  if (status === 'deadline') await core.abort(session);
  const list = /** @type {unknown} */ (
    JSON.parse(await core.automationRequest('{"action":"list"}'))
  );
  if (!Array.isArray(list)) throw new Error('missing definitions');
  const expected = calls.find(
    (c) =>
      c.status === 'completed' &&
      (intent === 'create'
        ? c.tool === 'AutomationCreate'
        : c.tool === 'AutomationManage' && c.action === intent),
  );
  let applied = false;
  let pending = false;
  if (intent !== 'list' && expected && list.length === 1) {
    const card = /** @type {unknown} */ (
      JSON.parse(
        await core.automationRequest(
          JSON.stringify({ action: 'card', session, call: expected.id }),
        ),
      )
    );
    if (isRecord(card) && card.state === 'pending' && typeof card.proposalId === 'string') {
      pending = true;
      const receipt = /** @type {unknown} */ (
        JSON.parse(
          await core.automationRequest(JSON.stringify({ action: 'confirm', id: card.proposalId })),
        )
      );
      if (isRecord(receipt) && isRecord(receipt.spec)) {
        applied =
          receipt.spec.title ===
            (intent === 'create' ? 'Weekly local check' : 'Renamed local check') &&
          receipt.spec.workspace === project;
      }
    }
  }
  console.log(
    JSON.stringify({
      model,
      intent,
      status,
      elapsedMs: Date.now() - start,
      calls: calls.map(({ tool, action, status }) => ({ tool, action, status })),
      definitionsBeforeConfirmation: list.length,
      pending,
      applied,
      passed:
        status === 'completed' && !!expected && list.length === 1 && (intent === 'list' || applied),
    }),
  );
} finally {
  clearTimeout(timer);
  if (core) await core.shutdown();
  await rm(work, { recursive: true, force: true });
}
