import { describe, expect, it } from 'vitest';

import { unreportedTail } from './compaction.js';
import { ContextUsageTracker, scaleCategories } from './context-usage.js';
import {
  MIN_SAMPLE_TOKENS,
  RATIO_BOUNDS,
  tailShortfall,
  TokenCalibration,
} from './token-calibration.js';

describe('measured token calibration (ADR-0147)', () => {
  it('measures per model, waits for enough samples, and ignores small requests', () => {
    const tokens = new TokenCalibration();
    tokens.observe('relay/glm-5.3', 500, 2_000);
    expect(tokens.measured('relay/glm-5.3')).toBeUndefined();
    tokens.observe('relay/glm-5.3', 10_000, 18_000);
    expect(tokens.ratio('relay/glm-5.3')).toBe(1);
    tokens.observe('relay/glm-5.3', 10_000, 18_000);
    expect(tokens.ratio('relay/glm-5.3')).toBeCloseTo(1.8, 5);
    expect(tokens.measured('relay/glm-5.3')?.samples).toBe(2);
    // Another model is measured on its own.
    expect(tokens.ratio('anthropic/claude-sonnet-5')).toBe(1);
  });

  it('moves the running mean toward new samples and clamps outliers', () => {
    const tokens = new TokenCalibration();
    tokens.observe('m', MIN_SAMPLE_TOKENS, MIN_SAMPLE_TOKENS);
    tokens.observe('m', MIN_SAMPLE_TOKENS, MIN_SAMPLE_TOKENS * 100);
    expect(tokens.ratio('m')).toBeCloseTo(1 + 0.3 * (RATIO_BOUNDS.max - 1), 5);
    const low = new TokenCalibration();
    low.observe('m', 10_000, 1);
    low.observe('m', 10_000, 1);
    expect(low.ratio('m')).toBe(RATIO_BOUNDS.min);
  });

  it('reserves the tail shortfall only for models that count more than estimated', () => {
    expect(tailShortfall(10_000, 1.5)).toBe(5_000);
    expect(tailShortfall(10_000, 1)).toBe(0);
    expect(tailShortfall(10_000, 0.7)).toBe(0);
  });

  it('measures the tail after the last response that reported its input', () => {
    const usage = (total: number) => ({ totalTokens: total });
    const messages = [
      { role: 'user', content: 'x'.repeat(4_000) },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: usage(1_200),
        stopReason: 'toolUse',
      },
      { role: 'toolResult', content: [{ type: 'text', text: 'y'.repeat(40_000) }] },
      // A failed response reported nothing: what follows it is still unreported.
      { role: 'assistant', content: [], usage: usage(0), stopReason: 'error' },
      { role: 'user', content: 'z'.repeat(400) },
    ];
    expect(unreportedTail(messages)).toBe(Math.ceil(40_400 / 4));
    expect(unreportedTail(messages.slice(0, 2))).toBe(0);
  });

  it('samples what consecutive requests grew by, so the shared prefix cancels out', () => {
    const calls: [string, number, number][] = [];
    const tokens = new TokenCalibration();
    let messages: unknown[] = [];
    const tracker = new ContextUsageTracker({
      sink: { event: () => undefined } as never,
      limits: () => ({
        contextWindow: 200_000,
        autoCompactThreshold: 160_000,
        autoCompact: 'on',
      }),
      mcpTools: () => new Set(),
      messages: () => messages,
      system: () => 's'.repeat(40_000),
      tools: () => [],
      observe: (model, estimated, reported) => {
        calls.push([model, estimated, reported]);
        tokens.observe(model, estimated, reported);
      },
    });
    let request: ((event: { messages: unknown[] }) => unknown) | undefined;
    void tracker.extension({
      on: (name: string, handler: (event: { messages: unknown[] }) => unknown) => {
        if (name === 'context_with_system') request = handler;
      },
    } as never);
    const send = (chars: number, reported: number, model = 'glm-5.3') => {
      messages = [...messages, { role: 'user', content: 'x'.repeat(chars) }];
      request?.({ messages });
      tracker.responded({
        role: 'assistant',
        provider: 'zai',
        model,
        usage: { input: reported, cacheRead: 0, cacheWrite: 0 },
      });
    };
    // A large fixed prefix (the system prompt) that the provider counts differently: no sample.
    send(400, 30_000);
    expect(calls).toEqual([]);
    // 8,000 new characters (2,000 estimated tokens) reported as 3,600 more: a ratio of 1.8.
    send(8_000, 33_600);
    expect(calls).toEqual([['zai/glm-5.3', 2_000, 3_600]]);
    expect(tokens.measured('zai/glm-5.3')).toEqual({ ratio: 1.8, samples: 1 });
    // Growth below the sample size is not a sample.
    send(400, 33_800);
    expect(tokens.measured('zai/glm-5.3')?.samples).toBe(1);
    // Another model, and the first request after a compaction, compare with nothing.
    send(8_000, 40_000, 'glm-5.2');
    tracker.compacted();
    send(8_000, 50_000, 'glm-5.2');
    expect(tokens.measured('zai/glm-5.2')).toBeUndefined();
  });

  it("scales an estimate into the model's measured tokens", () => {
    const categories = {
      systemPrompt: 100,
      tools: 50,
      mcpTools: 0,
      memory: 0,
      skills: 0,
      conversation: 1_000,
      toolResults: 3,
      unclassified: 0,
    };
    expect(scaleCategories(categories, 1)).toBe(categories);
    expect(scaleCategories(categories, 1.5)).toMatchObject({
      systemPrompt: 150,
      tools: 75,
      conversation: 1_500,
      toolResults: 5,
      unclassified: 0,
    });
  });
});
