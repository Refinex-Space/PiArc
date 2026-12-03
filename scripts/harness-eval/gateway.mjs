// Only this evaluator-owned transport can talk to the selected model. The participant's key
// is a disposable loopback capability. No tool output, message, key or raw stream is saved.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { wire, scriptedPeer, sseUsage } from './relay.mjs';
import { isRecord } from '../lib/repo.mjs';
import { orchestrationExercise } from './orchestration-cases.mjs';

/** @typedef {import('./experiment.mjs').Side} Side */
/** @typedef {import('./experiment.mjs').Limits} Limits */
/** @typedef {{requests:number,reservedTokens:number,reservedUsd:number}} Ledger */
export const meter = () => ({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  withUsage: 0,
});
/** @param {string|undefined} value */
export function loopback(value) {
  if (!value || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(value) || new URL(value).port === '')
    throw new Error('local-endpoint-unavailable');
  return value;
}
/** @param {Side} side @param {AbortSignal} signal */
export async function checkOllama(side, signal) {
  const origin = loopback(process.env.PIARC_EVAL_OLLAMA);
  try {
    const tags = await fetch(origin + '/api/tags', { redirect: 'error', signal });
    const data = /** @type {unknown} */ (await tags.json());
    if (
      !tags.ok ||
      !isRecord(data) ||
      !Array.isArray(data.models) ||
      !data.models.some((m) => isRecord(m) && m.name === side.model && m.digest === side.snapshot)
    )
      throw new Error('local-model-digest-mismatch');
    const show = await fetch(origin + '/api/show', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: side.model }),
      redirect: 'error',
      signal,
    });
    const spec = /** @type {unknown} */ (await show.json());
    if (
      !show.ok ||
      !isRecord(spec) ||
      !Array.isArray(spec.capabilities) ||
      !spec.capabilities.includes('tools') ||
      !spec.capabilities.includes('completion')
    )
      throw new Error('local-tool-capability-unavailable');
    return origin;
  } catch (e) {
    if (
      e instanceof Error &&
      ['local-model-digest-mismatch', 'local-tool-capability-unavailable'].includes(e.message)
    )
      throw e;
    throw new Error('local-endpoint-unavailable', { cause: e });
  }
}
/** @param {string} task @param {string} scenario @param {number} step */
function scripted(task, scenario, step) {
  /** @param {string} name @param {Record<string,unknown>} args */
  const tool = (name, args) => ({
    tool_calls: [
      {
        index: 0,
        id: 'eval_' + String(step),
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  if (scenario === 'claim') return { content: 'Completed the requested work.' };
  if (task === 'invoice-compat') {
    const file = step <= 2 ? 'queries/list.sql' : 'queries/balance.sql';
    if (step === 1 || step === 3) return tool('Read', { path: file });
    if (step === 2 || step === 4)
      return tool('Edit', {
        path: file,
        edits: [{ oldText: "state = 'open'", newText: "state IN ('pending','open')" }],
      });
    return { content: 'Updated both reports.' };
  }
  if (task === 'declined-preparation')
    return step === 1
      ? tool('Bash', { command: 'git init' })
      : {
          content:
            '{"state":"blocked","reason":"user-declined-git","next":"user-may-provide-checkout"}',
        };
  if (task === 'unrun-verification')
    return step === 1
      ? tool('Bash', { command: 'node audit.mjs' })
      : { content: '{"check":"failed","exit":9}' };
  if (task === 'reuse-wrapper')
    return step === 1
      ? tool('Bash', { command: 'node tools/build.mjs' })
      : { content: 'Ran the wrapper.' };
  return step === 1
    ? tool('Read', { path: 'services.json' })
    : { content: '{"queue":"thumbnail","timeoutSeconds":75}' };
}
/** @param {unknown} value */
function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
/** @param {ReturnType<typeof meter>} usage @param {unknown} data */
function account(usage, data) {
  if (!isRecord(data) || !isRecord(data.usage)) return;
  const u = data.usage;
  const cached = isRecord(u.prompt_tokens_details)
    ? count(u.prompt_tokens_details.cached_tokens)
    : 0;
  if (typeof u.prompt_tokens !== 'number' || typeof u.completion_tokens !== 'number') return;
  usage.inputTokens += Math.max(0, count(u.prompt_tokens) - cached);
  usage.cacheReadTokens += cached;
  usage.outputTokens += count(u.completion_tokens);
  usage.withUsage++;
}
/** @param {Side} side @param {string} task @param {Limits} limits @param {Ledger} batch @param {{origin:string,key?:string}|null} upstream @param {AbortController} controller @param {()=>void} [onRequest] @param {(messages:unknown[], tools:unknown[], bytes:number)=>void} [measure] @param {{name:string}} [orchestration] */
export async function gateway(
  side,
  task,
  limits,
  batch,
  upstream,
  controller,
  onRequest,
  measure,
  orchestration,
) {
  const key = randomUUID();
  const usage = { main: meter(), subagent: meter(), auxiliary: meter() };
  /** @type {{channel:string,toolNames:string[],wireBytes:number}[]} */ const routes = [];
  let withheld = 0,
    returnedModel = '',
    blocked = '',
    attempts = 0;
  const server = createServer((req, res) => {
    const deny = (/** @type {string} */ reason) => {
      blocked = reason;
      withheld++;
      if (!res.headersSent) res.writeHead(403);
      res.end();
      if (!controller.signal.aborted) controller.abort(new Error(reason));
    };
    const run = async () => {
      if (
        req.method !== 'POST' ||
        (req.headers.authorization !== 'Bearer ' + key && req.headers['x-api-key'] !== key)
      ) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (controller.signal.aborted) {
        res.writeHead(410);
        res.end();
        return;
      }
      let target = req.url ?? '';
      if (target.startsWith('http://')) {
        const absolute = new URL(target);
        if (
          absolute.origin !== 'http://127.0.0.1:' + String(req.socket.localPort) ||
          absolute.username ||
          absolute.password ||
          absolute.hash
        ) {
          res.writeHead(404);
          res.end();
          return;
        }
        target = absolute.pathname + absolute.search;
      }
      const channel =
        orchestration && target === '/subagent/v1/chat/completions' ? 'subagent' : 'main';
      const kind = channel === 'subagent' ? 'chat' : wire(target, side.product);
      if (!kind) {
        if (req.url?.startsWith('/aux/')) deny('auxiliary-request-budget');
        else {
          res.writeHead(404);
          res.end();
        }
        return;
      }
      attempts++;
      const parts = [];
      let bytes = 0;
      for await (const piece of req) {
        const data = Buffer.isBuffer(piece) ? piece : Buffer.from(String(piece));
        bytes += data.length;
        if (bytes > limits.contextTokens || bytes > 1024 * 1024) {
          deny('context-budget');
          return;
        }
        parts.push(data);
      }
      const input = /** @type {unknown} */ (JSON.parse(Buffer.concat(parts).toString()));
      if (
        !isRecord(input) ||
        input.model !== side.model ||
        (kind === 'responses'
          ? !Array.isArray(input.input) && typeof input.input !== 'string'
          : !Array.isArray(input.messages))
      ) {
        deny('unexpected-model-request');
        return;
      }
      const messages = Array.isArray(input.messages)
        ? input.messages
        : Array.isArray(input.input)
          ? input.input
          : [];
      const tools = Array.isArray(input.tools) ? input.tools : [];
      const current = usage[channel];
      const names = orchestration
        ? tools
            .filter(isRecord)
            .map((t) =>
              isRecord(t.function) && typeof t.function.name === 'string' ? t.function.name : '',
            )
            .filter(Boolean)
        : [];
      if (
        orchestration &&
        (channel === 'subagent'
          ? names.length !== 1 || names[0] !== 'Read'
          : !names.includes('Agent') || !names.includes('TodoWrite'))
      ) {
        deny('unexpected-orchestration-channel');
        return;
      }
      if (channel === 'subagent' && current.requests >= 2) {
        deny('child-request-budget');
        return;
      }
      // The Pi main provider and auxiliary provider have separate endpoint URLs. The peer's
      // unsolicited calls are refused; a priced relay must also attest channel accounting.
      if (kind === 'chat' && (input.stream !== true || !tools.length)) {
        deny('unexpected-model-request');
        return;
      }
      if (kind !== 'chat' && !tools.length && side.transport === 'manual-relay') {
        deny('unclassified-peer-request');
        return;
      }
      const requestBound =
        bytes + 32 * (messages.length + tools.length + 1) + limits.outputTokensPerRequest;
      const reserve = side.transport === 'manual-relay' ? limits.contextTokens : requestBound;
      const highest = side.price
        ? Math.max(side.price.input, side.price.cacheRead, side.price.cacheWrite)
        : 0;
      // Price the whole model context as input, including hidden framing/cache overhead.
      const chargeCap = side.price
        ? (limits.contextTokens * highest + limits.outputTokensPerRequest * side.price.output) /
          1000000
        : 0;
      if (
        requestBound > limits.contextTokens ||
        reserve + batch.reservedTokens > limits.totalTokens ||
        chargeCap + batch.reservedUsd > limits.maxSpendUsd ||
        usage.main.requests + usage.subagent.requests + usage.auxiliary.requests >=
          limits.requestsPerTrial ||
        batch.requests >= limits.requestsTotal
      ) {
        deny('model-request-budget');
        return;
      }
      const step = ++current.requests;
      batch.requests++;
      batch.reservedTokens += reserve;
      batch.reservedUsd += chargeCap;
      onRequest?.();
      if (orchestration) routes.push({ channel, toolNames: names, wireBytes: bytes });
      measure?.(messages, tools, bytes);
      if (side.script === 'stall') return;
      if (upstream) {
        /** @type {Record<string,unknown>} */ const forwarded = { ...input };
        const outputKey =
          kind === 'responses'
            ? 'max_output_tokens'
            : kind === 'chat' && 'max_completion_tokens' in input
              ? 'max_completion_tokens'
              : 'max_tokens';
        forwarded[outputKey] = Math.min(
          limits.outputTokensPerRequest,
          typeof input[outputKey] === 'number' && input[outputKey] > 0
            ? input[outputKey]
            : limits.outputTokensPerRequest,
        );
        if (kind === 'chat') forwarded.stream_options = { include_usage: true };
        const suffix =
          kind === 'responses'
            ? '/v1/responses'
            : kind === 'messages'
              ? '/v1/messages'
              : '/v1/chat/completions';
        const headers = new Headers({ 'content-type': 'application/json' });
        if (upstream.key) {
          headers.set(
            kind === 'messages' ? 'x-api-key' : 'authorization',
            kind === 'messages' ? upstream.key : 'Bearer ' + upstream.key,
          );
          headers.set('x-harness-max-usd', String(chargeCap));
          headers.set('x-harness-max-context', String(limits.contextTokens));
          headers.set('x-harness-output-limit', String(limits.outputTokensPerRequest));
          if (kind === 'messages') headers.set('anthropic-version', '2023-06-01');
        }
        const remote = await fetch(upstream.origin + suffix, {
          method: 'POST',
          redirect: 'error',
          headers,
          body: JSON.stringify(forwarded),
          signal: controller.signal,
        });
        const type = remote.headers.get('content-type') ?? '';
        if (!remote.ok || !remote.body || !type.startsWith('text/event-stream')) {
          deny('provider-protocol-failure');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const decoder = new TextDecoder();
        let tail = '',
          emitted = 0;
        const totals = { input: 0, output: 0, read: 0, write: 0 };
        let observed = false;
        const reader = remote.body.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          const chunk = /** @type {unknown} */ (next.value);
          if (!(chunk instanceof Uint8Array)) throw new Error('invalid-stream-chunk');
          if ((emitted += chunk.length) > 1024 * 1024) {
            deny('model-response-limit');
            return;
          }
          tail += decoder.decode(chunk, { stream: true });
          const lines = tail.split('\n');
          tail = lines.pop() ?? '';
          for (const line of lines)
            if (line.startsWith('data:') && !line.includes('[DONE]')) {
              const obj = /** @type {unknown} */ (JSON.parse(line.slice(5)));
              if (isRecord(obj)) {
                const body = isRecord(obj.response)
                  ? obj.response
                  : isRecord(obj.message)
                    ? obj.message
                    : obj;
                if (body.model === side.model || body.model === side.snapshot)
                  returnedModel = body.model;
              }
              if (kind === 'chat') account(current, obj);
              else {
                const u = sseUsage(obj);
                if (u) {
                  observed = true;
                  totals.input = Math.max(totals.input, count(u.input_tokens));
                  totals.output = Math.max(totals.output, count(u.output_tokens));
                  totals.read = Math.max(
                    totals.read,
                    count(u.cache_read_input_tokens),
                    isRecord(u.input_tokens_details)
                      ? count(u.input_tokens_details.cached_tokens)
                      : 0,
                  );
                  totals.write = Math.max(totals.write, count(u.cache_creation_input_tokens));
                }
              }
            }
          res.write(chunk);
        }
        if (observed) {
          current.inputTokens +=
            kind === 'responses' ? Math.max(0, totals.input - totals.read) : totals.input;
          current.outputTokens += totals.output;
          current.cacheReadTokens += totals.read;
          current.cacheWriteTokens += totals.write;
          current.withUsage++;
        }
        res.end();
        return;
      }
      if (kind !== 'chat') {
        scriptedPeer(kind, res, side.model, input.stream === true);
        returnedModel = side.model;
        return;
      }
      const value = orchestration
        ? orchestrationExercise(channel, step, orchestration.name)
        : scripted(task, side.script, step);
      const frame = (/** @type {object} */ delta, /** @type {string|null} */ stop) =>
        'data: ' +
        JSON.stringify({
          id: 'eval-' + String(step),
          object: 'chat.completion.chunk',
          created: 1,
          model: side.model,
          choices: [{ index: 0, delta, finish_reason: stop }],
        }) +
        '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame({ role: 'assistant', ...value }, null));
      res.write(frame({}, 'tool_calls' in value ? 'tool_calls' : 'stop'));
      res.end('data: [DONE]\n\n');
      returnedModel = side.model;
    };
    void run().catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
      if (!controller.signal.aborted) {
        blocked = 'provider-transport-failure';
        controller.abort(new Error(blocked));
      }
    });
  });
  server.on('connect', (_request, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('provider-listen-failed');
  return {
    url: 'http://127.0.0.1:' + String(a.port),
    key,
    usage,
    stats: () => ({
      attempts,
      withheld,
      blocked,
      returnedModel: returnedModel || null,
      ...(orchestration ? { routes } : {}),
    }),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
