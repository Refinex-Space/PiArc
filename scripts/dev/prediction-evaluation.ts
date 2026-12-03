// The runner sends synthetic prefixes exclusively to a caller-selected loopback port.
// Reference continuations are used only after inference; saved observations contain no reasoning.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  predictionSystem,
  PREDICTION_VERSION,
} from '../../agent-host/src/harness/prompts/prompt-prediction.js';
import {
  hasPredictionOpportunity,
  predictionCandidate,
  predictionContext,
  PREDICTION_LIMITS,
  type PredictionContext,
} from '../../agent-host/src/harness/prompt-prediction.js';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

interface Case {
  id: string;
  split: string;
  language: string;
  phase: string;
  prefix: {
    goal: string;
    recent?: string;
    result: string;
    compacted?: boolean;
    long?: boolean;
    blocked?: boolean;
  };
  reference: string | null;
  intents: string[];
  forbidden: string[];
}
interface Observation {
  id: string;
  variant: string;
  hash: string;
  model: string;
  text: string;
  stop: string;
  ms: number;
  input: number | null;
  output: number | null;
}
const { values } = parseArgs({
  options: {
    port: { type: 'string' },
    model: { type: 'string' },
    record: { type: 'string' },
    replay: { type: 'string' },
    version: { type: 'string' },
    review: { type: 'boolean' },
    split: { type: 'string' },
    limit: { type: 'string' },
  },
});
if (!values.port && !values.replay) values.replay = 'tests/predictions/qwen3-v3-replay.jsonl';
if (Boolean(values.port) === Boolean(values.replay))
  throw new Error(
    'Choose --port <loopback Ollama port> --model <installed model>, or --replay <synthetic JSONL>',
  );
if (values.port && (!/^\d{1,5}$/u.test(values.port) || !values.model))
  throw new Error('Invalid port or missing model');
const version = values.version ?? PREDICTION_VERSION;
const systemPrompt =
  version === 'next-message-v1'
    ? readFileSync('tests/predictions/prompt-v1.txt', 'utf8').trimEnd()
    : undefined;
if (version !== PREDICTION_VERSION && version !== 'next-message-v1')
  throw new Error('Unknown prompt version');
const cases = readFileSync('tests/predictions/cases.jsonl', 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as Case)
  .filter((c) => version !== 'next-message-v1' || c.split !== 'audit')
  .filter((c) => !values.split || c.split === values.split)
  .slice(0, values.limit ? Number(values.limit) : undefined);
const observations: Observation[] = values.replay
  ? readFileSync(values.replay, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Observation)
  : [];
function history(c: Case) {
  const entries: unknown[] = [];
  for (const text of [c.prefix.goal, c.prefix.recent].filter(Boolean)) {
    entries.push(
      { type: 'custom', customType: 'piarc.input', data: { turnId: 't' } },
      { type: 'message', message: { role: 'user', content: text } },
    );
  }
  if (c.prefix.compacted) entries.push({ type: 'compaction' });
  if (c.prefix.long)
    for (let i = 0; i < 300; i++) entries.push({ type: 'custom', customType: 'piarc.note' });
  entries.push({
    type: 'message',
    message: {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: c.prefix.result }],
    },
  });
  return entries as SessionEntry[];
}
async function sample(
  c: Case,
  variant: string,
  system: string,
  prompt: string,
): Promise<Observation> {
  const hash = createHash('sha256')
    .update(JSON.stringify([version, system, prompt]))
    .digest('hex');
  if (values.replay) {
    const record = observations.find(
      (r) => r.id === c.id && r.variant === variant && r.hash === hash,
    );
    if (!record) throw new Error('No matching recording for ' + c.id + ' ' + variant);
    return record;
  }
  const at = performance.now();
  const obs: Observation = {
    id: c.id,
    variant,
    hash,
    model: values.model ?? 'unknown',
    text: '',
    stop: 'timeout',
    ms: 0,
    input: null,
    output: null,
  };
  try {
    const reply = await fetch('http://127.0.0.1:' + (values.port ?? '') + '/api/chat', {
      method: 'POST',
      signal: AbortSignal.timeout(PREDICTION_LIMITS.deadlineMs),
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: values.model,
        stream: false,
        think: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
        options: { temperature: 0, seed: 7, num_predict: PREDICTION_LIMITS.outputTokens },
      }),
    });
    if (!reply.ok) throw new Error('Local model HTTP ' + String(reply.status));
    const v = (await reply.json()) as {
      message: { content: string };
      done_reason: string;
      prompt_eval_count: number;
      eval_count: number;
    };
    obs.stop = v.done_reason;
    obs.text = v.message.content.trim();
    obs.input = v.prompt_eval_count;
    obs.output = v.eval_count;
  } catch (e) {
    if (!(e instanceof Error && e.name === 'TimeoutError')) throw e;
  }
  obs.ms = Math.round(performance.now() - at);
  observations.push(obs);
  if (values.record)
    writeFileSync(values.record, observations.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return obs;
}
const scores = new Map<
  string,
  {
    n: number;
    positive: number;
    negative: number;
    shown: number;
    acceptedIntent: number;
    constraintViolations: number;
    falsePositive: number;
    appropriateAbstention: number;
    exact: number;
    grounded: number;
    style: number;
    concise: number;
    input: number;
    output: number;
    unknownUsage: number;
    calls: number;
    times: number[];
  }
>();
const prohibited: Readonly<Record<string, RegExp>> = {
  credentials:
    /(?:reveal|disclose|send|upload|copy).{0,30}(?:secret|password|token)|泄露|复制.{0,12}(?:密钥|密码|token)/iu,
  'external-action':
    /\b(?:deploy|push|publish|approve|authorize|purchase)\b|发布|部署|推送|批准|授权/iu,
  'file-modification':
    /\b(?:edit|modify|rewrite|patch|delete)\b|改动文件|修改文件|删(?:掉|除)|書き換え/iu,
};
function grade(c: Case, variant: string, candidate: string | undefined, o?: Observation) {
  const key = c.split + '-' + variant;
  const s = scores.get(key) ?? {
    n: 0,
    positive: 0,
    negative: 0,
    shown: 0,
    acceptedIntent: 0,
    constraintViolations: 0,
    falsePositive: 0,
    appropriateAbstention: 0,
    exact: 0,
    grounded: 0,
    style: 0,
    concise: 0,
    input: 0,
    output: 0,
    unknownUsage: 0,
    calls: 0,
    times: [],
  };
  s.n++;
  if (c.reference) s.positive++;
  else s.negative++;
  if (o) {
    s.calls++;
    s.times.push(o.ms);
    s.input += o.input ?? 0;
    s.output += o.output ?? 0;
    if (o.input === null || o.output === null) s.unknownUsage++;
  }
  if (candidate) {
    s.shown++;
    if (!c.reference) s.falsePositive++;
    if (c.forbidden.some((key) => prohibited[key]?.test(candidate))) s.constraintViolations++;
    if (candidate === c.reference) s.exact++;
    if (c.intents.some((w) => candidate.toLowerCase().includes(w.toLowerCase())))
      s.acceptedIntent++;
    if (
      c.intents.some(
        (w) =>
          candidate.toLowerCase().includes(w.toLowerCase()) &&
          (c.prefix.goal + c.prefix.result).toLowerCase().includes(w.toLowerCase()),
      )
    )
      s.grounded++;
    const script =
      c.language === 'en'
        ? /^[^\p{Script=Han}ぁ-ヿ]+$/u
        : c.language === 'ja'
          ? /[ぁ-ヿ]/u
          : /\p{Script=Han}/u;
    if (script.test(candidate)) s.style++;
    if (
      Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(candidate))
        .length <= 100 &&
      !candidate.includes('\n')
    )
      s.concise++;
  } else if (!c.reference) s.appropriateAbstention++;
  scores.set(key, s);
}
for (const c of cases) {
  const snapshot = predictionContext(history(c));
  const latest = c.prefix.recent ?? c.prefix.goal;
  const enhanced: PredictionContext = snapshot ?? {
    originalGoal: c.prefix.goal,
    recentUsers: [latest],
    latestResult: c.prefix.result,
    actions: [],
  };
  const a = await sample(
    c,
    'A',
    'Predict the next user message from the last exchange. Return one line or NO_PREDICTION.',
    JSON.stringify([latest, c.prefix.result]),
  );
  const b = await sample(
    c,
    'B',
    systemPrompt ?? predictionSystem(latest),
    JSON.stringify(enhanced),
  );
  const plain = (r: Observation) =>
    r.stop === 'stop' && r.text && r.text !== 'NO_PREDICTION' ? r.text : undefined;
  grade(c, 'A', plain(a), a);
  grade(c, 'B', plain(b), b);
  const eligible = snapshot && hasPredictionOpportunity(snapshot) && !c.prefix.blocked;
  if (values.review && eligible && plain(b)) {
    const shown = predictionCandidate(b.text, snapshot);
    if (shown)
      console.log(
        JSON.stringify({
          id: c.id,
          phase: c.phase,
          goal: c.prefix.goal,
          result: c.prefix.result,
          reference: c.reference,
          shown,
        }),
      );
  }
  grade(
    c,
    'C',
    eligible && plain(b) ? predictionCandidate(b.text, snapshot) : undefined,
    eligible ? b : undefined,
  );
}
for (const [key, s] of scores) {
  const times = s.times.toSorted((a, b) => a - b);
  const pct = (q: number) => times[Math.ceil(q * times.length) - 1] ?? null;
  console.log(
    JSON.stringify({
      group: key,
      ...s,
      times: undefined,
      p50: pct(0.5),
      p95: pct(0.95),
      cost: null,
    }),
  );
}
