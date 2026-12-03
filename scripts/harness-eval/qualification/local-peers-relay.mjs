// Local-model qualification only. The native CLI and PiArc keep their own tools and wire
// messages. The relay sees a disposable test credential and never persists message content.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { isRecord } from '../../lib/repo.mjs';
import { loopback } from '../gateway.mjs';

/** Read at most one error chunk and persist only a fixed diagnostic category. A native
 * provider error can quote its request, so its text never enters artifacts or CLI output.
 * @param {Response} response */
async function rejection(response) {
  if (!response.body) return 'local-native-protocol-unavailable';
  const reader = response.body.getReader();
  try {
    const chunk = await reader.read();
    const text =
      chunk.value instanceof Uint8Array
        ? new TextDecoder().decode(chunk.value.subarray(0, 4096)).toLowerCase()
        : '';
    if (text.includes('tool') && /custom|unsupported|not supported|unknown/u.test(text))
      return 'local-native-tool-format';
    if (/thinking|reasoning/u.test(text)) return 'local-native-thinking-setting';
    if (/context|too long|token limit/u.test(text)) return 'local-native-context-limit';
    if (/model.*not found|unknown model/u.test(text)) return 'local-native-model-unavailable';
    return 'local-native-protocol-unavailable';
  } finally {
    await reader.cancel();
  }
}

/** @param {unknown} input @param {string} goal */
function isMainTask(input, goal) {
  if (typeof input === 'string') return input.trim() === goal;
  if (!Array.isArray(input)) return false;
  const messages = /** @type {unknown[]} */ (input);
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!isRecord(message) || message.role !== 'user') continue;
    const blocks =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content;
    if (!Array.isArray(blocks)) return false;
    const text = blocks
      .filter(isRecord)
      .filter((b) => b.type === 'text' || b.type === 'input_text')
      .map((b) => b.text)
      .filter((v) => typeof v === 'string');
    if (!text.length) continue; // An Anthropic user-role tool result is not a new user task.
    return text.some((t) => t.split(/\r?\n/u).some((line) => line.trim() === goal));
  }
  return false;
}

/** @param {string} origin @param {string} model @param {string} snapshot @param {string} goal
 * @param {'messages'|'responses'} protocol @param {import('../experiment.mjs').Limits} limits
 * @param {number} trialsPerArm @param {NonNullable<import('../experiment.mjs').Side['price']>} price */
export async function localRelay(
  origin,
  model,
  snapshot,
  goal,
  protocol,
  limits,
  trialsPerArm,
  price,
) {
  const upstream = loopback(origin);
  if (
    limits.maxSpendUsd !== 0 ||
    [price.input, price.output, price.cacheRead, price.cacheWrite].some((v) => v !== 0)
  )
    throw new Error('local-relay-must-cost-zero');
  const state = () => ({
    handshakes: 0,
    sent: 0,
    trialSent: 0,
    completedStreams: 0,
    inputBytes: 0,
    outputBytes: 0,
    trials:
      /** @type {{requests:number,streams:number,statuses:number[],refusals:string[]}[]} */ ([]),
    rejected: /** @type {Record<string,number>} */ ({}),
    upstreamStatuses: /** @type {Record<string,number>} */ ({}),
  });
  const states = { piarc: state(), peer: state() },
    tokens = { piarc: randomUUID(), peer: randomUUID() };
  const server = createServer((req, res) => {
    const role = /** @type {const} */ (['piarc', 'peer']).find(
      (r) =>
        req.headers.authorization === 'Bearer ' + tokens[r] ||
        req.headers['x-api-key'] === tokens[r],
    );
    if (!role) {
      res.writeHead(403).end();
      return;
    }
    const s = states[role];
    const reject = (/** @type {string} */ reason, code = 403) => {
      s.rejected[reason] = (s.rejected[reason] ?? 0) + 1;
      s.trials.at(-1)?.refusals.push(reason);
      if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'local-evaluation', message: reason } }));
    };
    const run = async () => {
      if (req.method === 'GET' && req.url === '/harness-eval/capabilities') {
        if (s.handshakes >= trialsPerArm) {
          reject('trial-ceiling');
          return;
        }
        s.handshakes++;
        s.trialSent = 0;
        s.trials.push({ requests: 0, streams: 0, statuses: [], refusals: [] });
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            format: 'piarceval-relay/1',
            model,
            snapshot,
            price,
            independentCeilings: true,
            mainOnly: true,
          }),
        );
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/' + protocol) {
        reject('wrong-wire', 404);
        return;
      }
      const headers = req.headers;
      if (
        headers['x-harness-max-usd'] !== '0' ||
        headers['x-harness-max-context'] !== String(limits.contextTokens) ||
        headers['x-harness-output-limit'] !== String(limits.outputTokensPerRequest)
      ) {
        reject('missing-hard-ceiling');
        return;
      }
      if (
        !s.handshakes ||
        s.trialSent >= limits.requestsPerTrial ||
        states.piarc.sent + states.peer.sent >= limits.requestsTotal
      ) {
        reject('request-ceiling');
        return;
      }
      /** @type {Buffer[]} */ const buffers = [];
      let bytes = 0;
      for await (const piece of req) {
        const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(String(piece));
        bytes += chunk.length;
        if (bytes > limits.contextTokens || bytes > 1024 * 1024) {
          reject('input-byte-ceiling', 413);
          return;
        }
        buffers.push(chunk);
      }
      const raw = Buffer.concat(buffers),
        body = /** @type {unknown} */ (JSON.parse(raw.toString('utf8')));
      if (
        !isRecord(body) ||
        body.model !== model ||
        body.stream !== true ||
        !Array.isArray(body.tools) ||
        !body.tools.length
      ) {
        reject('unclassified-local-request');
        return;
      }
      const cap = body[protocol === 'messages' ? 'max_tokens' : 'max_output_tokens'];
      if (
        typeof cap !== 'number' ||
        !Number.isSafeInteger(cap) ||
        cap < 1 ||
        cap > limits.outputTokensPerRequest
      ) {
        reject('output-token-ceiling');
        return;
      }
      if (!isMainTask(body[protocol === 'messages' ? 'messages' : 'input'], goal)) {
        reject('non-main-user-task');
        return;
      }
      s.trialSent++;
      s.sent++;
      s.inputBytes += bytes;
      const attempt = s.trials.at(-1);
      if (!attempt) throw new Error('missing-trial');
      attempt.requests++;
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, limits.trialSeconds * 1000);
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        const response = await fetch(upstream + '/v1/' + protocol, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            ...(protocol === 'messages' ? { 'anthropic-version': '2023-06-01' } : {}),
          },
          body: raw,
          signal: controller.signal,
        });
        const status = String(response.status);
        s.upstreamStatuses[status] = (s.upstreamStatuses[status] ?? 0) + 1;
        attempt.statuses.push(response.status);
        if (
          !response.ok ||
          !response.body ||
          !response.headers.get('content-type')?.startsWith('text/event-stream')
        ) {
          reject(await rejection(response), response.ok ? 502 : response.status);
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const reader = response.body.getReader();
        let emitted = 0;
        for (;;) {
          const frame = await reader.read();
          if (frame.done) break;
          const chunk = /** @type {unknown} */ (frame.value);
          if (!(chunk instanceof Uint8Array)) throw new Error('invalid-stream-chunk');
          emitted += chunk.byteLength;
          s.outputBytes += chunk.byteLength;
          if (emitted > 2 * 1024 * 1024) {
            controller.abort();
            s.rejected['response-byte-ceiling'] = (s.rejected['response-byte-ceiling'] ?? 0) + 1;
            res.destroy();
            return;
          }
          res.write(chunk);
        }
        s.completedStreams++;
        attempt.streams++;
        res.end();
      } finally {
        clearTimeout(timer);
      }
    };
    void run().catch(() => {
      if (!res.headersSent) reject('local-upstream-interrupted', 502);
      else res.destroy();
    });
  });
  server.on('connect', (_req, socket) => {
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('local-relay-listen-failed');
  return {
    url: 'http://127.0.0.1:' + String(address.port),
    tokens,
    stats: () => states,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
