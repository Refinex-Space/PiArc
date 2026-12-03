import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { localRelay } from './local-peers-relay.mjs';

const limits = {
  requestsPerTrial: 1,
  requestsTotal: 2,
  contextTokens: 4000,
  outputTokensPerRequest: 32,
  totalTokens: 8000,
  trialSeconds: 5,
  batchSeconds: 12,
  maxSpendUsd: 0,
};
const price = { date: '2026-12-03', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const goal = 'Read the synthetic receipt.';
it.each(['messages', 'responses'])(
  'forwards the authorized native %s bytes to loopback under independent limits',
  async (wire) => {
    const protocol = wire === 'messages' ? 'messages' : 'responses';
    /** @type {string[]} */ const received = [];
    const server = createServer((request, response) => {
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers['x-api-key']).toBeUndefined();
      /** @type {Buffer[]} */ const chunks = [];
      request.on('data', (/** @type {Buffer} */ c) => {
        chunks.push(c);
      });
      request.on('end', () => {
        received.push(Buffer.concat(chunks).toString());
        response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('missing port');
    const relay = await localRelay(
      'http://127.0.0.1:' + String(a.port),
      'fixture',
      'fixed',
      goal,
      protocol,
      limits,
      1,
      price,
    );
    const auth = { authorization: 'Bearer ' + relay.tokens.peer };
    const headers = {
      ...auth,
      'content-type': 'application/json',
      'x-harness-max-usd': '0',
      'x-harness-max-context': '4000',
      'x-harness-output-limit': '32',
    };
    const make = (/** @type {string} */ text) => ({
      model: 'fixture',
      stream: true,
      tools: [{ name: 'Read' }],
      ...(protocol === 'messages'
        ? { messages: [{ role: 'user', content: [{ type: 'text', text }] }], max_tokens: 32 }
        : {
            input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
            max_output_tokens: 32,
          }),
    });
    const send = (/** @type {string} */ text) =>
      fetch(relay.url + '/v1/' + wire, {
        method: 'POST',
        headers,
        body: JSON.stringify(make(text)),
      });
    try {
      expect((await fetch(relay.url + '/harness-eval/capabilities', { headers: {} })).status).toBe(
        403,
      );
      const hello = await fetch(relay.url + '/harness-eval/capabilities', { headers: auth });
      expect(await hello.json()).toMatchObject({
        model: 'fixture',
        mainOnly: true,
        snapshot: 'fixed',
        price,
      });
      expect((await send('A different task.')).status).toBe(403);
      expect(received).toHaveLength(0);
      const valid = await send(goal);
      expect(valid.status).toBe(200);
      await valid.text();
      expect(received).toEqual([JSON.stringify(make(goal))]);
      expect((await send(goal)).status).toBe(403);
      expect(
        (await fetch(relay.url + '/harness-eval/capabilities', { headers: auth })).status,
      ).toBe(403);
      const stats = relay.stats().peer;
      expect(stats.sent).toBe(1);
      expect(stats.trials[0]?.requests).toBe(1);
      expect(JSON.stringify(stats)).not.toContain(goal);
      expect(JSON.stringify(stats)).not.toContain(relay.tokens.peer);
    } finally {
      await relay.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
