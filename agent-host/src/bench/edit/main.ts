// The edit benchmark (ADR-0146). Run through `node scripts/harness-eval/edit-bench.mjs`, which builds the
// engine bridge, bundles this file and passes `--bridge`. See docs/research/2026-12-adaptive-edit.md.
//
//   --mode offline                 careful and perturbed payloads, no model (deterministic)
//   --mode live --models zai:glm-5.3-flash[,…] --key-env NAME [--base-url URL]
//   [--formats replace,anchored,patch] [--tasks id,…] [--repeat N] [--concurrency N] [--out DIR]
//
// The live mode calls a real provider: it reads the API key from the environment variable named
// by --key-env (never from files) and prints the number of runs before starting.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createModels, createProvider, type Api, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import type { EditFormat } from '@piarc/protocol';

import { isEditFormat } from '../../tools/edit-format.js';
import { EngineBridge } from './bridge.js';
import { loadCorpus, type Task } from './corpus.js';
import { runLive, type LiveRun, type LiveSetup } from './live.js';
import { readCosts, runOffline } from './offline.js';
import { liveMarkdown, offlineMarkdown, summarize } from './report.js';

function args(): Map<string, string> {
  const out = new Map<string, string>();
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i] ?? '';
    if (!name.startsWith('--')) continue;
    out.set(
      name.slice(2),
      argv[i + 1]?.startsWith('--') === false ? (argv[(i += 1)] ?? '') : 'true',
    );
  }
  return out;
}

function list(value: string | undefined): string[] {
  return value === undefined || value === '' || value === 'all' ? [] : value.split(',');
}

function selectTasks(all: Task[], ids: string[]): Task[] {
  if (ids.length === 0) return all;
  const known = new Set(all.map((t) => t.id));
  for (const id of ids) if (!known.has(id)) throw new Error(`unknown task ${id}`);
  return all.filter((t) => ids.includes(t.id));
}

async function offline(bridge: EngineBridge, tasks: Task[], out: string): Promise<void> {
  const rows = await runOffline(bridge, tasks);
  const reads = readCosts(tasks);
  writeFileSync(path.join(out, 'offline.json'), `${JSON.stringify({ rows, reads }, null, 2)}\n`);
  const markdown = offlineMarkdown(rows, reads);
  writeFileSync(path.join(out, 'offline.md'), markdown);
  process.stdout.write(markdown);
}

/** A catalog model behind a bench provider that resolves the key from `keyEnv`. */
function setupModel(
  spec: string,
  keyEnv: string,
  baseUrl: string | undefined,
  bridge: EngineBridge,
): LiveSetup {
  const [provider = '', id = ''] = spec.split(':');
  const catalog = getBuiltinModels(
    provider as Parameters<typeof getBuiltinModels>[0],
  ) as Model<Api>[];
  const found = catalog.find((m) => m.id === id);
  if (found === undefined) throw new Error(`model ${spec} is not in pi-ai's catalog`);
  if (found.api !== 'openai-completions')
    throw new Error(`${spec}: only OpenAI-compatible models are wired`);
  const key = process.env[keyEnv];
  if (key === undefined || key === '') throw new Error(`environment variable ${keyEnv} is empty`);
  const model: Model<Api> = {
    ...found,
    provider: 'edit-bench',
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: 'edit-bench',
      name: 'Edit benchmark',
      auth: {
        apiKey: {
          name: keyEnv,
          resolve: () => Promise.resolve({ auth: { apiKey: key }, source: 'env' }),
        },
      },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  return { models, model, label: spec, bridge };
}

async function live(
  bridge: EngineBridge,
  tasks: Task[],
  options: Map<string, string>,
  out: string,
): Promise<void> {
  const keyEnv = options.get('key-env');
  if (keyEnv === undefined) throw new Error('--key-env names the variable holding the API key');
  const formats = list(options.get('formats')).filter(isEditFormat);
  const chosen: EditFormat[] = formats.length > 0 ? formats : ['replace', 'anchored', 'patch'];
  const repeat = Number(options.get('repeat') ?? '1');
  const concurrency = Number(options.get('concurrency') ?? '4');
  const setups = list(options.get('models')).map((m) =>
    setupModel(m, keyEnv, options.get('base-url'), bridge),
  );
  const jobs: (() => Promise<LiveRun>)[] = [];
  for (const setup of setups)
    for (let r = 1; r <= repeat; r += 1)
      for (const task of tasks)
        for (const format of chosen) jobs.push(() => runLive(setup, task, format, r));
  process.stdout.write(
    `edit bench: ${String(jobs.length)} runs (${String(setups.length)} model(s) × ${String(tasks.length)} tasks × ${String(chosen.length)} formats × ${String(repeat)})\n`,
  );
  const runs: LiveRun[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const job = jobs[next];
      next += 1;
      if (job === undefined) break;
      const run = await job();
      runs.push(run);
      process.stdout.write(
        `${run.success ? 'ok  ' : 'FAIL'} ${run.model} ${run.format.padEnd(8)} ${run.task}${run.error === undefined ? '' : ` (${run.error.slice(0, 80)})`}\n`,
      );
      writeFileSync(
        path.join(out, 'live.json'),
        `${JSON.stringify({ runs, summary: summarize(runs) }, null, 2)}\n`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  const markdown = liveMarkdown(runs);
  writeFileSync(path.join(out, 'live.md'), markdown);
  process.stdout.write(markdown);
}

async function main(): Promise<void> {
  const options = args();
  const bridgePath = options.get('bridge');
  if (bridgePath === undefined) throw new Error('--bridge names the edit-bridge binary');
  const root = options.get('root') ?? path.join('tests', 'edit-bench');
  const out =
    options.get('out') ??
    path.join('tmp', 'edit-bench', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(out, { recursive: true });
  const tasks = selectTasks(loadCorpus(root), list(options.get('tasks')));
  const bridge = new EngineBridge(bridgePath);
  try {
    if (options.get('mode') === 'live') await live(bridge, tasks, options, out);
    else await offline(bridge, tasks, out);
    process.stdout.write(`\nreports in ${out}\n`);
  } finally {
    bridge.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
