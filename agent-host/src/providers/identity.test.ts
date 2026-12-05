import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { describe, expect, it } from 'vitest';

import { compareVersions, identify, isLoopback, normalizeModelName } from './identity.js';
import { isBuiltinProvider } from './preferences.js';

const id = (provider: string, model: string, baseUrl?: string) =>
  identify({ provider, id: model, baseUrl }, isBuiltinProvider);

describe('model identity (ADR-0147)', () => {
  it('reads one model the same under every provider spelling', () => {
    const spellings: [string, string][] = [
      ['anthropic', 'claude-opus-4-8'],
      ['github-copilot', 'claude-opus-4.8'],
      ['amazon-bedrock', 'us.anthropic.claude-opus-4-8-v1:0'],
      ['openrouter', 'anthropic/claude-opus-4.8:batch'],
      ['vercel-ai-gateway', 'anthropic/claude-opus-4.8-batch'],
      ['google-vertex', 'claude-opus-4-8@20260101'],
    ];
    for (const [provider, model] of spellings) {
      expect(id(provider, model), `${provider}/${model}`).toMatchObject({
        vendor: 'anthropic',
        family: 'claude',
        version: [4, 8],
        variants: ['opus'],
      });
    }
  });

  it('parses versions, tiers, sizes and snapshots', () => {
    const cases: [string, string, Record<string, unknown>][] = [
      [
        'anthropic',
        'claude-haiku-4-5-20251001',
        { version: [4, 5], variants: ['haiku'], snapshot: '20251001' },
      ],
      ['anthropic', 'claude-3-5-sonnet-20241022', { version: [3, 5], variants: ['sonnet'] }],
      ['anthropic', 'claude-fable-5-2', { version: [5, 2], variants: ['fable'] }],
      [
        'openai',
        'gpt-5.3-codex-spark',
        { family: 'gpt', version: [5, 3], variants: ['codex', 'spark'] },
      ],
      [
        'openai',
        'gpt-4o-2024-08-06',
        { family: 'gpt', version: [4], variants: ['o'], snapshot: '20240806' },
      ],
      ['openai', 'o4-mini', { family: 'o', version: [4], variants: ['mini'] }],
      [
        'google',
        'gemini-3.1-flash-lite-preview',
        { family: 'gemini', version: [3, 1], variants: ['flash', 'lite', 'preview'] },
      ],
      [
        'zai',
        'glm-5.3-flash',
        { vendor: 'zhipu', family: 'glm', version: [5, 3], variants: ['flash'] },
      ],
      ['mistral', 'zai-glm-5-3-flash', { family: 'glm', version: [5, 3], variants: ['flash'] }],
      [
        'moonshotai',
        'kimi-k2.7-code',
        { vendor: 'moonshot', family: 'kimi', version: [2, 7], variants: ['code'] },
      ],
      ['kimi-coding', 'k3.1-pro', { family: 'kimi', version: [3, 1], variants: ['pro'] }],
      [
        'qwen-token-plan',
        'deepseek-v4.1-flash-1017',
        { family: 'deepseek', version: [4, 1], variants: ['flash'], snapshot: '1017' },
      ],
      ['mistral', 'deepseek-v4-1-flash-1017', { family: 'deepseek', version: [4, 1] }],
      ['amazon-bedrock', 'deepseek.v3-v1:0', { family: 'deepseek', version: [3] }],
      [
        'minimax',
        'MiniMax-M3.1-Flash',
        { vendor: 'minimax', family: 'minimax', version: [3, 1], variants: ['flash'] },
      ],
      [
        'fireworks',
        'accounts/fireworks/models/qwen3p8-2p4t-a95b',
        { vendor: 'alibaba', family: 'qwen', version: [3, 8] },
      ],
      [
        'huggingface',
        'Qwen/Qwen3-235B-A22B-Instruct-2507',
        { family: 'qwen', version: [3], variants: ['instruct'], snapshot: '2507' },
      ],
      [
        'xiaomi',
        'mimo-v2.6-pro',
        { vendor: 'xiaomi', family: 'mimo', version: [2, 6], variants: ['pro'] },
      ],
      [
        'mistral',
        'devstral-2512',
        { family: 'mistral', version: [], variants: ['devstral'], snapshot: '2512' },
      ],
      [
        'mistral',
        'mistral-large-4-0-8',
        { family: 'mistral', version: [4, 0, 8], variants: ['mistral', 'large'] },
      ],
      ['openrouter', 'x-ai/grok-4.20', { vendor: 'xai', family: 'grok', version: [4, 20] }],
    ];
    for (const [provider, model, expected] of cases) {
      expect(id(provider, model), `${provider}/${model}`).toMatchObject(expected);
    }
  });

  it('tells hosts apart, and trusts no name from an unknown endpoint', () => {
    expect(id('anthropic', 'claude-sonnet-5').host).toBe('vendor');
    expect(id('github-copilot', 'claude-sonnet-5').host).toBe('subscription');
    expect(id('qwen-token-plan-cn', 'glm-5.3').host).toBe('subscription');
    expect(id('openrouter', 'anthropic/claude-sonnet-5').host).toBe('aggregator');
    expect(id('amazon-bedrock', 'anthropic.claude-sonnet-5').host).toBe('cloud');
    expect(id('corp-gateway', 'claude-sonnet-5', 'https://ai.example.com/v1').host).toBe('custom');
    expect(id('ollama', 'qwen3:32b', 'http://127.0.0.1:11434/v1')).toMatchObject({
      host: 'local',
      family: 'qwen',
      version: [3],
    });
    // An unrecognized name keeps its normalized form and no family.
    expect(id('corp-gateway', 'house-model-7', 'https://ai.example.com/v1')).toMatchObject({
      vendor: undefined,
      family: undefined,
      name: 'house-model-7',
      host: 'custom',
    });
  });

  it('recognizes loopback endpoints only', () => {
    for (const url of ['http://localhost:1234/v1', 'http://127.0.0.1:8080', 'http://[::1]:11434'])
      expect(isLoopback(url), url).toBe(true);
    for (const url of ['https://api.example.com', 'http://10.0.0.5:8000', 'not a url', undefined])
      expect(isLoopback(url), String(url)).toBe(false);
  });

  it('normalizes routing decorations away', () => {
    expect(normalizeModelName('~openai/gpt-astra-latest')).toBe('gpt-astra-latest');
    expect(normalizeModelName('@cf/zai-org/glm-5.2')).toBe('glm-5.2');
    expect(normalizeModelName('google/gemma-4-31b-it:free')).toBe('gemma-4-31b-it');
    expect(compareVersions([5, 10], [5, 9])).toBeGreaterThan(0);
    expect(compareVersions([5], [5, 0])).toBe(0);
  });

  it('recognizes every built-in model of the vendors the harness has rules for', () => {
    const families = new Map<string, string>([
      ['anthropic', 'claude'],
      ['deepseek', 'deepseek'],
      ['zai', 'glm'],
      ['moonshotai', 'kimi'],
      ['moonshotai-cn', 'kimi'],
      ['minimax', 'minimax'],
      ['minimax-cn', 'minimax'],
      ['xai', 'grok'],
      ['xiaomi', 'mimo'],
      ['kimi-coding', 'kimi'],
    ]);
    const missed: string[] = [];
    for (const provider of getBuiltinProviders()) {
      const family = families.get(provider);
      for (const model of getBuiltinModels(provider)) {
        const identity = id(provider, model.id, model.baseUrl);
        if (family !== undefined && identity.family !== family)
          missed.push(`${provider}/${model.id}`);
        // Every first-party model parses to some family with a release or a tier word.
        if (identity.family !== undefined)
          expect(identity.version.length + identity.variants.length, model.id).toBeGreaterThan(0);
      }
    }
    // `kimi-for-coding` is the plan's alias without a release; everything else is recognized.
    expect(
      missed.filter(
        (m) => !m.endsWith('kimi-for-coding') && !m.endsWith('kimi-for-coding-highspeed'),
      ),
    ).toEqual([]);
  });
});
