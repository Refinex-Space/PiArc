import { describe, expect, it, vi } from 'vitest';
import {
  normalizeContext,
  type Api,
  type AssistantMessage,
  type Model,
} from '@earendil-works/pi-ai';
import type { HostedSession } from './session-types.js';
import type { Workspace } from './workspace.js';
import { PromptPredictions, routePrediction } from './prompt-predictions.js';

function fixture() {
  const model = {
    provider: 'test',
    id: 'session-model',
    api: 'anthropic-messages',
    baseUrl: 'https://test.invalid/v1',
    contextWindow: 8192,
    maxTokens: 1024,
    cost: { input: 1, output: 2 },
  } as Model<Api>;
  const pending = Promise.withResolvers<AssistantMessage>();
  const stream = vi.fn(() => ({ result: () => pending.promise }));
  const entries: Record<string, unknown> = {
    a: {
      id: 'a',
      parentId: null,
      type: 'custom',
      customType: 'piarc.input',
      data: { turnId: 't' },
    },
    b: {
      id: 'b',
      parentId: 'a',
      type: 'message',
      message: { role: 'user', content: 'Fix this and run the integration tests.' },
    },
    c: {
      id: 'c',
      parentId: 'b',
      type: 'message',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Integration tests are pending.' }],
      },
    },
  };
  const manager = { getLeafId: vi.fn(() => 'c'), getEntry: (id: string) => entries[id] };
  const session = {
    sessionId: 'session',
    model,
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    agent: {
      streamFunction: (
        _model: Model<Api>,
        _context: unknown,
        opts: { onResponse?: (r: unknown, m: Model<Api>) => void },
      ) => {
        opts.onResponse?.(
          {
            status: 200,
            headers: {
              'x-balance-remaining': '8',
              'x-account-spend-remaining': '9',
              'x-key-spend-remaining': '2',
            },
          },
          model,
        );
      },
    },
  };
  const hosted = {
    runtime: { session },
    preparing: new Map(),
    delivering: [],
    queue: { items: [] },
    harness: { planMode: { mode: 'default' } },
    projector: { predictionTurn: 't', predictionLeaf: 'c' },
  } as unknown as HostedSession;
  const workspace = {
    preferences: {},
    modelRuntime: { streamSimple: stream, hasConfiguredAuth: () => true },
  } as unknown as Workspace;
  const engine = new PromptPredictions();
  engine.observe(hosted.runtime.session);
  const warm = () =>
    hosted.runtime.session.agent.streamFunction(model, normalizeContext({ messages: [] }), {
      sessionId: 'session',
    });
  const finish = () => {
    pending.resolve({
      stopReason: 'stop',
      provider: model.provider,
      model: model.id,
      content: [{ type: 'text', text: 'Run the integration tests.' }],
      usage: { input: 54, output: 6, cacheRead: 0, cacheWrite: 0 },
    } as AssistantMessage);
  };
  const request = (cancel = false, id = 'r') =>
    engine.request(hosted, workspace, {
      sessionId: 'session',
      requestId: id,
      turnId: 't',
      route: 'auto',
      cancel,
    });
  return { model, manager, session, hosted, engine, warm, request, finish, stream };
}

describe('isolated prediction lifecycle', () => {
  it('refuses cold quota, running sessions, unsettled history, plan mode and nonempty queues before inference', async () => {
    for (const change of ['cold', 'running', 'leaf', 'plan', 'queue', 'compacting'] as const) {
      const f = fixture();
      if (change !== 'cold') await f.warm();
      if (change === 'running') f.session.isStreaming = true;
      if (change === 'compacting') f.session.isCompacting = true;
      if (change === 'leaf') f.manager.getLeafId.mockReturnValue('missing');
      if (change === 'plan') Object.assign(f.hosted.harness.planMode, { mode: 'plan' });
      if (change === 'queue') Object.assign(f.hosted.queue, { items: [{}] });
      expect((await f.request()).text).toBeUndefined();
      expect(f.stream).not.toHaveBeenCalled();
    }
  });
  it('uses a standalone policy-bound model call, preserves the branch and consumes a turn once', async () => {
    const f = fixture();
    await f.warm();
    const request = f.request();
    f.finish();
    const result = await request;
    expect(result).toMatchObject({
      text: 'Run the integration tests.',
      leaf: 'c',
      usage: { input: 54, output: 6 },
    });
    expect(f.stream).toHaveBeenCalledWith(
      f.model,
      expect.anything(),
      expect.objectContaining({
        disableContinuation: true,
        maxRetries: 0,
        cacheRetention: 'none',
        maxTokens: 80,
      }),
    );
    expect(await f.request()).toEqual({ outcome: 'duplicate' });
    expect(f.stream).toHaveBeenCalledTimes(1);
  });
  it.each(['cancel', 'leaf', 'config', 'newTurn', 'close'])(
    'drops a late charged response after %s',
    async (change) => {
      const f = fixture();
      await f.warm();
      const request = f.request();
      if (change === 'cancel') await f.request(true);
      if (change === 'leaf') f.manager.getLeafId.mockReturnValue('rewound');
      if (change === 'config') f.engine.reset([f.hosted]);
      if (change === 'newTurn') f.hosted.projector.predictionTurn = undefined;
      if (change === 'close') f.hosted.closed = true;
      f.finish();
      const r = await request;
      expect(r.outcome).toBe('expired');
      expect(r.text).toBeUndefined();
      expect(r.usage?.input).toBe(54);
    },
  );
  it('never sends context to a different provider or endpoint even with an explicit auxiliary model', () => {
    const { model } = fixture();
    for (const alt of [
      { ...model, provider: 'elsewhere' },
      { ...model, baseUrl: 'https://different.invalid/' },
      { ...model, id: 'other-tenant', headers: { 'X-Organization': 'other-test-account' } },
    ]) {
      expect(routePrediction(model, alt, 'auxiliary')).toBeUndefined();
      expect(routePrediction(model, alt, 'auto')).toBe(model);
    }
    const cheap = { ...model, id: 'small', cost: { ...model.cost, input: 0.2 } };
    expect(routePrediction(model, cheap, 'auto')).toBe(cheap);
    expect(routePrediction(model, cheap, 'session')).toBe(model);
    expect(routePrediction(model, undefined, 'auxiliary')).toBeUndefined();
  });
});
