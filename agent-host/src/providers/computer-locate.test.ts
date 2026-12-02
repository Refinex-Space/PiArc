import { createServer } from 'node:http';
import { once } from 'node:events';
import { createModels, createProvider, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { expect, it } from 'vitest';
import { locateComputer } from './computer-locate.js';

it('sends one fixture image to the disclosed endpoint and accepts only an in-bounds point', async () => {
  const bodies: string[] = [];
  let answer = '[0,0]';
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (part: string) => {
      body += part;
    });
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = { id: 'fixture', model: 'test', created: 1, object: 'chat.completion.chunk' };
      for (const choice of [
        { index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ])
        res.write('data: ' + JSON.stringify({ ...chunk, choices: [choice] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture port');
    const baseUrl = 'http://127.0.0.1:' + String(address.port) + '/v1';
    const models = createModels();
    const model: Model<'openai-completions'> = {
      id: 'test',
      provider: 'fixture',
      api: 'openai-completions',
      name: 'Test',
      baseUrl,
      input: ['text', 'image'],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      maxTokens: 1024,
      contextWindow: 4096,
    };
    models.setProvider(
      createProvider({
        id: 'fixture',
        name: 'Fixture',
        models: [model],
        api: openAICompletionsApi(),
        auth: {
          apiKey: {
            name: 'test',
            resolve: () => Promise.resolve({ source: 'test', auth: { apiKey: 'fixture-only' } }),
          },
        },
      }),
    );
    const target = { provider: 'fixture', model: 'test' };
    const { endpoint } = await locateComputer(models, target);
    expect(bodies).toHaveLength(0);
    const image =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
    const locate = {
      ...target,
      recipient: endpoint,
      query: 'the pixel',
      width: 1,
      height: 1,
      png: image,
    };
    await expect(
      locateComputer(models, { ...locate, recipient: endpoint + '/different' }),
    ).rejects.toThrow();
    expect(bodies).toHaveLength(0);
    expect(await locateComputer(models, locate)).toEqual({ endpoint, point: [0, 0] });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(image);
    answer = '[1,0]';
    expect(await locateComputer(models, locate)).toEqual({ endpoint });
    expect(bodies).toHaveLength(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});
