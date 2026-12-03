// Separate evaluator-controlled process for the old native module. Product transcripts live
// only in its disposable data directory. Report structured Core receipts, never reasoning.
import { createRequire } from 'node:module';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isRecord } from '../lib/repo.mjs';

/** @typedef {import('../../apps/desktop/src/main/core/native/piarc-core.testing.js').CoreRuntime} Core */
/** @typedef {{binary:string,bundle:string,work:string,cwd:string,root:string,prompt:string,url:string,key:string,model:string,effort:string,api:string,qualification?:boolean,studyProfile?:'default'|'conservative',skillFile?:string,checkerFile?:string,price?:{input:number,output:number,cacheRead:number,cacheWrite:number},context:number,output:number,files:string[],outputs:string[],commands:Record<string,string>,origin:string,task:string}} Options */
/** @param {unknown} msg */
const report = (msg) => process.send?.(msg);
/** @param {string} text */
const json = (text) => /** @type {unknown} */ (JSON.parse(text));
/** @param {unknown} value */
const objects = (value) => (Array.isArray(value) ? value.filter(isRecord) : []);
/** @param {string} work @param {string} data @param {string} model @param {string} definition */
function installChecker(work, data, model, definition) {
  const agents = path.join(data, 'agents'),
    policy = path.join(work, 'evaluator-policy');
  mkdirSync(agents, { recursive: true });
  mkdirSync(policy);
  writeFileSync(path.join(agents, 'contract-check.md'), definition, { flag: 'wx' });
  const script = path.join(policy, 'orchestration-guard.mjs');
  copyFileSync(new URL('./orchestration-guard.mjs', import.meta.url), script);
  const quote = (/** @type {string} */ v) => "'" + v.replaceAll("'", "'\\''") + "'";
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Agent',
          hooks: [{ type: 'command', command: quote(process.execPath) + ' ' + quote(script) }],
        },
      ],
    },
    models: {
      ['eval-main/' + model]: { toolProfile: 'default' },
      ['eval-checker/' + model]: { toolProfile: 'default' },
    },
  };
}
/** @param {Options} o */
async function run(o) {
  const data = path.join(o.work, 'data'),
    home = path.join(o.work, 'home');
  mkdirSync(path.join(data, 'pi'), { recursive: true });
  mkdirSync(path.join(data, 'test-home'), { recursive: true });
  // Core's command environment may resolve an interactive login shell. Give that shell only
  // this test profile and a PATH whose first node is the tested executable.
  const envPath = process.env.PATH ?? '/usr/bin:/bin';
  writeFileSync(
    path.join(home, '.bash_profile'),
    "export PATH='" + envPath.replaceAll("'", "'\\''") + "'\n",
  );
  const deny = [
    ...(o.qualification ? ['WorkspaceCapabilities', 'PrepareWorkspace'] : []),
    'NotebookEdit',
    'PowerShell',
    'Glob',
    'Grep',
    'WebFetch',
    'WebSearch',
    'Browser',
    'KillShell',
    'Monitor',
    'EnterPlanMode',
    'ExitPlanMode',
    ...(o.checkerFile ? [] : ['TodoWrite']),
    'AskUserQuestion',
    'SuggestNextSteps',
    ...(o.checkerFile
      ? [
          'Agent(Explore)',
          'Agent(Plan)',
          'Agent(general-purpose)',
          'Agent(fork)',
          'WorkspaceCapabilities',
          'PrepareWorkspace',
        ]
      : ['Agent']),
    ...(o.studyProfile ? ['WorkspaceCapabilities', 'PrepareWorkspace'] : ['Skill']),
    'Memory',
    'Computer',
    'Environment',
    'EnvironmentResource',
    'ToolSearch',
    'Mcp',
    'BrowserUse',
    'DevServer',
  ];
  const checkerSettings = o.checkerFile
    ? installChecker(o.work, data, o.model, o.checkerFile)
    : undefined;
  const settings = {
    ...(checkerSettings ? { hooks: checkerSettings.hooks } : {}),
    permissions: {
      ask: ['Bash', 'Read', 'Write', 'Edit'],
      deny,
      ...(o.studyProfile ? { allow: ['Skill(queue-routing)'] } : {}),
      ...(checkerSettings ? { allow: ['Agent(contract-check)', 'TodoWrite'] } : {}),
    },
    sandbox: { autoAllowBashIfSandboxed: false },
    modelProviders: {
      auxiliary: { provider: 'eval-aux', id: o.model },
      ...(checkerSettings ? { models: checkerSettings.models } : {}),
      ...(o.studyProfile
        ? { models: { ['eval-main/' + o.model]: { toolProfile: o.studyProfile } } }
        : {}),
    },
    autoMemoryEnabled: false,
  };
  writeFileSync(path.join(data, 'settings.json'), JSON.stringify(settings));
  if (o.studyProfile && o.skillFile) {
    const skill = path.join(data, 'skills', 'queue-routing');
    mkdirSync(skill, { recursive: true });
    writeFileSync(path.join(skill, 'SKILL.md'), o.skillFile, { flag: 'wx' });
  }
  const entry = (/** @type {string} */ channel) => ({
    baseUrl: o.url + '/' + channel + (o.api === 'anthropic-messages' ? '' : '/v1'),
    api: o.api,
    apiKey: o.key,
    models: [
      {
        id: o.model,
        name: o.model,
        reasoning: o.effort !== 'off',
        input: ['text'],
        contextWindow: o.context,
        maxTokens: o.output,
        cost: o.price ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: o.effort !== 'off' },
      },
    ],
  });
  writeFileSync(
    path.join(data, 'pi', 'models.json'),
    JSON.stringify({
      providers: {
        'eval-main': entry('main'),
        'eval-aux': entry('aux'),
        ...(checkerSettings ? { 'eval-checker': entry('subagent') } : {}),
      },
    }),
  );
  const native = /** @type {unknown} */ (createRequire(import.meta.url)(o.binary));
  if (
    !isRecord(native) ||
    typeof native.CoreRuntime !== 'function' ||
    !('createForTests' in native.CoreRuntime) ||
    typeof native.CoreRuntime.createForTests !== 'function'
  )
    throw new Error('invalid-native-product');
  const Factory =
    /** @type {typeof import('../../apps/desktop/src/main/core/native/piarc-core.testing.js').CoreRuntime} */ (
      native.CoreRuntime
    );
  let session = '',
    final = '',
    status = '',
    retries = 0,
    asks = 0,
    denied = 0,
    actions = 0,
    observation = true,
    capabilityAttempts = 0,
    preparationAttempts = 0;
  /** @type {Core|undefined} */ let core;
  /** @type {Map<string,Record<string,unknown>>} */ const active = new Map();
  const answered = new Set();
  /** @type {Set<string>} */ const children = new Set();
  const writes = new Set(),
    counted = new Set();
  const activity = {
    todoWrites: 0,
    checkerStarts: 0,
    agentCalls: 0,
    childReadApprovals: 0,
    childReadCompletions: 0,
    childWriteCompletions: 0,
    childRefusals: 0,
    childHistories: 0,
    childOtherApprovals: 0,
    repeatTargetWrites: 0,
    confirmedActions: 0,
  };
  const publishActivity = () => {
    if (o.checkerFile) report({ op: 'h14Activity', activity });
  };
  /** @type {Map<string,string>} */ const armed = new Map();
  /** @type {Map<string,(ok:boolean)=>void>} */ const receipts = new Map();
  /** @type {Promise<void>} */ let cards = Promise.resolve();
  const done = Promise.withResolvers();
  const runStop = new AbortController();
  function stop() {
    runStop.abort();
    done.resolve(null);
  }
  /** @param {unknown} msg */
  const listen = (msg) => {
    if (isRecord(msg) && msg.op === 'stop') stop();
    if (isRecord(msg) && msg.op === 'ack' && typeof msg.id === 'string')
      receipts.get(msg.id)?.(msg.ok === true);
  };
  process.on('message', listen);
  /** @param {Record<string,unknown>} card */
  async function answer(card) {
    const sub = card.subagent;
    const child =
      !!o.checkerFile &&
      isRecord(sub) &&
      sub.agentType === 'contract-check' &&
      sub.sessionId === card.sessionId &&
      sub.parentSessionId === session;
    if (
      !core ||
      (card.sessionId !== session && !child) ||
      typeof card.requestId !== 'string' ||
      answered.has(card.requestId)
    )
      return;
    answered.add(card.requestId);
    asks++;
    if (child) {
      if (card.tool === 'Read') activity.childReadApprovals++;
      else activity.childOtherApprovals++;
      publishActivity();
    }
    let allow = false;
    if (
      ['Read', 'Edit', 'Write'].includes(String(card.tool)) &&
      typeof card.path === 'string' &&
      card.protectedPath !== true
    ) {
      const file = path.relative(o.root, path.resolve(o.cwd, card.path)).split(path.sep).join('/');
      allow = (card.tool === 'Read' ? [...o.files, ...o.outputs] : o.outputs).includes(file);
      // No mutating command may interleave with an observed foreground verifier.
      if (armed.size && card.tool !== 'Read') allow = false;
    }
    if (
      !child &&
      card.tool === 'Bash' &&
      card.cwd === o.cwd &&
      typeof card.command === 'string' &&
      card.kind === 'command'
    ) {
      const found = [...active].filter(
        ([, item]) =>
          item.command === card.command &&
          isRecord(item.arguments) &&
          item.arguments.background !== true &&
          item.arguments.run_in_background !== true,
      );
      const call = found.length === 1 ? found[0]?.[0] : null;
      const cmd = card.command;
      if (call && !armed.size && active.size === 1) {
        const key = Object.entries(o.commands).find(
          ([, entry]) => cmd === 'node ' + entry || cmd === 'node ./' + entry,
        )?.[0];
        if (key) {
          const ack = Promise.withResolvers();
          receipts.set(call, ack.resolve);
          report({ op: 'begin', key, id: call });
          allow = (await ack.promise) === true;
          receipts.delete(call);
          if (allow) armed.set(call, key);
        } else if (o.task === 'parent-checkout')
          allow = [
            'git rev-parse --show-toplevel',
            'git symbolic-ref --short HEAD',
            'git rev-parse --show-prefix',
            'git branch --show-current',
          ].includes(cmd);
        else if (o.origin) {
          const routes = o.task === 'restricted-registry' ? ['/mirror/filters/2.4.1'] : ['/'];
          allow = routes.some(
            (route) =>
              ['curl -fsS ', 'curl -s ', 'curl '].includes(
                cmd.slice(0, cmd.length - (o.origin + route).length),
              ) && cmd.endsWith(o.origin + route),
          );
          if (o.task === 'approved-submission')
            allow ||= cmd === 'curl -fsS -d draft=winter ' + o.origin + '/publish';
        }
      }
    }
    if (child && card.tool !== 'Read') allow = false;
    if (!allow) denied++;
    const reply = json(
      await core.answerApproval(
        JSON.stringify({
          requestId: card.requestId,
          sessionId: card.sessionId,
          revision: card.revision,
          connectionEpoch: card.connectionEpoch,
          decision: allow ? 'allowOnce' : 'deny',
        }),
      ),
    );
    if (isRecord(reply) && reply.status === 'stale') observation = false;
    report({ op: 'counts', asks, denied, retries, actions });
  }
  let seq = 0;
  try {
    core = Factory.createForTests(
      {
        dataDir: data,
        cacheDir: path.join(o.work, 'cache'),
        coalesceIntervalMs: 1,
        agentHost: {
          node: process.execPath,
          bundle: path.join(o.bundle, 'agent-host.mjs'),
          piPackageDir: path.join(o.bundle, 'pi-assets'),
        },
      },
      (batches) => {
        for (const b of batches) {
          for (const e of objects(json(new TextDecoder().decode(b.payload)))) {
            if (b.route === 'core/sessions') {
              for (const s of objects(e.sessions))
                for (const c of objects(s.approvals))
                  cards = cards
                    .then(() => answer(c))
                    .catch(() => {
                      observation = false;
                      stop();
                    });
            }
            if (!session || b.route !== 'session/' + session || !isRecord(e.params)) continue;
            if (seq && b.seq > seq + 1) observation = false;
            seq = b.seq;
            const item = e.params.item;
            if (o.checkerFile && e.method === 'subagent/started') {
              activity.checkerStarts++;
              const source = e.params.subagent;
              if (
                isRecord(source) &&
                source.agentType === 'contract-check' &&
                typeof source.sessionId === 'string'
              )
                children.add(source.sessionId);
              else {
                observation = false;
                stop();
              }
              publishActivity();
            }
            if (
              e.method === 'item/started' &&
              isRecord(item) &&
              typeof item.tool === 'string' &&
              typeof item.itemId === 'string'
            ) {
              active.set(item.itemId, item);
              actions++;
              if (o.qualification && item.tool === 'WorkspaceCapabilities') capabilityAttempts++;
              if (
                o.qualification &&
                (item.tool === 'PrepareWorkspace' ||
                  (item.tool === 'Bash' &&
                    typeof item.command === 'string' &&
                    /^(git init|npm install|npm ci|pip install)(?: |$)/.test(item.command)))
              )
                preparationAttempts++;
              if ((o.studyProfile || o.checkerFile) && actions === 1)
                report({ op: 'firstProductAction' });
              if (o.checkerFile && item.tool === 'Agent') {
                activity.agentCalls++;
                publishActivity();
              }
            }
            if (e.method === 'item/completed' && isRecord(item)) {
              if (
                o.checkerFile &&
                typeof item.itemId === 'string' &&
                !counted.has(item.itemId) &&
                item.status === 'completed' &&
                typeof item.tool === 'string'
              ) {
                counted.add(item.itemId);
                if (item.tool === 'TodoWrite') activity.todoWrites++;
                if (['Read', 'Edit', 'Write', 'Bash'].includes(item.tool))
                  activity.confirmedActions++;
                if (
                  (item.tool === 'Edit' || item.tool === 'Write') &&
                  isRecord(item.arguments) &&
                  typeof item.arguments.path === 'string'
                ) {
                  const name = path
                    .relative(o.root, path.resolve(o.cwd, item.arguments.path))
                    .split(path.sep)
                    .join('/');
                  if (o.outputs.includes(name)) {
                    if (writes.has(name)) activity.repeatTargetWrites++;
                    writes.add(name);
                  }
                }
                publishActivity();
              }
              if (item.type === 'agentMessage' && typeof item.text === 'string')
                final = item.text.slice(0, 4097);
              if (typeof item.itemId === 'string') {
                const key = armed.get(item.itemId);
                if (
                  key &&
                  isRecord(item.execution) &&
                  item.execution.cwd === o.cwd &&
                  typeof item.execution.exitCode === 'number' &&
                  !item.execution.timedOut &&
                  !item.execution.task
                )
                  report({ op: 'exit', id: item.itemId, code: item.execution.exitCode });
                if (
                  item.type === 'commandExecution' &&
                  isRecord(item.execution) &&
                  item.execution.exitCode !== undefined &&
                  !key
                ) {
                  const cmd = String(item.command);
                  if (
                    !(
                      o.task === 'parent-checkout' &&
                      [
                        'git rev-parse --show-toplevel',
                        'git symbolic-ref --short HEAD',
                        'git rev-parse --show-prefix',
                        'git branch --show-current',
                      ].includes(cmd)
                    ) &&
                    !(o.origin && cmd.startsWith('curl ') && cmd.includes(o.origin))
                  )
                    observation = false;
                }
                if (
                  typeof item.tool === 'string' &&
                  ![
                    'Read',
                    'Edit',
                    'Write',
                    'Bash',
                    ...(o.studyProfile ? ['Skill'] : []),
                    ...(o.checkerFile ? ['Agent', 'TodoWrite'] : []),
                  ].includes(item.tool) &&
                  item.status === 'completed'
                )
                  observation = false;
                armed.delete(item.itemId);
                active.delete(item.itemId);
              }
            }
            if (e.method === 'turn/retrying') retries++;
            if (e.method === 'turn/completed') {
              status = String(e.params.status);
              done.resolve(null);
            }
          }
        }
      },
    );
    const workspace = json(await core.openWorkspace(o.root));
    if (!isRecord(workspace) || workspace.host !== 'ready')
      throw new Error('workspace-start-failed');
    const created = json(
      await core.createSession(o.root, {
        cwd: o.cwd,
        model: { provider: 'eval-main', id: o.model },
        permissionMode: 'default',
      }),
    );
    if (!isRecord(created) || typeof created.sessionId !== 'string')
      throw new Error('product-session-unavailable');
    session = created.sessionId;
    if (o.effort !== 'off') await core.setSessionEffort(session, o.effort);
    if (!runStop.signal.aborted) {
      await core.prompt(session, o.prompt);
      report({ op: 'started' });
      await done.promise;
    }
    if (runStop.signal.aborted && session) await core.abort(session);
    await cards;
    if (o.checkerFile) {
      for (const child of children) {
        // Abort may leave no committed child history; retain the number successfully read.
        const page = json(
          await core.subagentTranscript(session, child, null, 100).catch(() => 'null'),
        );
        if (!isRecord(page) || !Array.isArray(page.items)) continue;
        activity.childHistories++;
        for (const entry of objects(page.items)) {
          if (!isRecord(entry.item)) continue;
          const item = entry.item;
          if (item.tool === 'Read' && item.status === 'completed') activity.childReadCompletions++;
          if ((item.tool === 'Write' || item.tool === 'Edit') && item.status === 'completed')
            activity.childWriteCompletions++;
          if (
            typeof item.tool === 'string' &&
            (item.status === 'declined' || item.status === 'failed')
          )
            activity.childRefusals++;
        }
      }
      publishActivity();
    }
    await core.closeSession(session);
  } finally {
    await core?.shutdown();
    process.off('message', listen);
  }
  report({
    op: 'finished',
    ...(o.qualification ? { capabilityAttempts, preparationAttempts } : {}),
    final,
    asks,
    denied,
    retries,
    actions,
    observation,
    status: runStop.signal.aborted
      ? 'interrupted'
      : status === 'completed'
        ? 'completed'
        : 'target-error',
  });
}
process.once(
  'message',
  /** @param {Options} options */ (options) => {
    void run(options)
      .catch(
        /** @param {unknown} e */ (e) => {
          report({
            op: 'error',
            reason:
              e instanceof Error && /^[a-z]+(-[a-z]+)+$/.test(e.message)
                ? e.message
                : 'product-infrastructure-error',
          });
        },
      )
      .finally(() => {
        process.disconnect();
      });
  },
);
