import { describe, expect, it } from 'vitest';

import { resolveHarness, type HarnessRule } from '../providers/harness-policy.js';
import { identify } from '../providers/identity.js';
import {
  isBuiltinProvider,
  ModelPreferencesStore,
  parsePreferences,
} from '../providers/preferences.js';
import { engineText, excerptText } from './edit.js';
import { withEditFormat } from './edit-presentations.js';
import { DEFAULT_PROFILE } from './profile.js';

const model = { provider: 'zai', id: 'glm-4.6' };

describe('Edit format choice', () => {
  it('uses the per-model setting, then the rules, then replacement', () => {
    const rules: HarnessRule[] = [
      {
        id: 'test.patch.glm',
        dimension: 'editFormat',
        value: 'patch',
        match: { family: ['glm'] },
        evidence: { validation: 'inferred', source: 'test' },
      },
    ];
    const format = (ref: { provider: string; id: string }) =>
      resolveHarness(
        {
          identity: identify(ref, isBuiltinProvider),
          catalogReliability: 'unknown',
          editEngine: true,
        },
        rules,
      ).editFormat;
    expect(format(model)).toEqual({
      value: 'patch',
      source: 'rule',
      rule: 'test.patch.glm',
      validation: 'inferred',
    });
    expect(format({ provider: 'x', id: 'y' })).toEqual({ value: 'replace', source: 'default' });

    const prefs = new ModelPreferencesStore();
    prefs.set(parsePreferences({ models: { 'zai/glm-4.6': { editFormat: 'anchored' } } }));
    // Without Core's edit engine every model gets the replacement format.
    expect(prefs.editFormat(model)).toBe('replace');
    expect(prefs.harness(model, 'unknown').editFormat.source).toBe('dependency');
    prefs.editEngine = true;
    expect(prefs.editFormat(model)).toBe('anchored');
    expect(prefs.harness(model, 'unknown').editFormat.source).toBe('user');
    expect(prefs.editFormat({ provider: 'zai', id: 'other' })).toBe('replace');
    expect(() => parsePreferences({ models: { a: { editFormat: 'hashline' } } })).toThrow(
      /editFormat/,
    );
  });

  it('routes model families by identity, whatever the provider spells', () => {
    const cases: [string, string, string][] = [
      ['anthropic', 'claude-sonnet-4-5', 'anchored'],
      ['openrouter', 'anthropic/claude-haiku-4.5', 'anchored'],
      ['github-copilot', 'claude-opus-4.8', 'anchored'],
      ['amazon-bedrock', 'us.anthropic.claude-opus-4-8-v1:0', 'anchored'],
      ['openai', 'gpt-5.2-codex', 'anchored'],
      ['openai-codex', 'gpt-5.3-codex-spark', 'replace'],
      ['google', 'gemini-3-pro', 'anchored'],
      ['xai', 'grok-4.1-fast', 'anchored'],
      ['zai', 'glm-5.2', 'anchored'],
      ['zai', 'glm-4.7', 'anchored'],
      ['zai', 'glm-5.3-flash', 'replace'],
      // Mistral spells GLM 5.3 Flash with dashes; the raw-id table missed the exception.
      ['mistral', 'zai-glm-5-3-flash', 'replace'],
      ['qwen-token-plan-cn', 'qwen3.7-plus', 'anchored'],
      ['fireworks', 'accounts/fireworks/models/qwen3p7-plus', 'anchored'],
      ['qwen-token-plan-cn', 'qwen3.8-flash', 'replace'],
      ['fireworks', 'accounts/fireworks/models/qwen3p8-2p4t-a95b', 'replace'],
      ['qwen-token-plan-cn', 'kimi-k2.6', 'replace'],
      ['kimi-coding', 'k3.1-pro', 'replace'],
      ['qwen-token-plan-cn', 'deepseek-v4-flash', 'replace'],
      ['qwen-token-plan-cn', 'MiniMax-M2.5', 'replace'],
      ['openrouter', 'stepfun/step-3.7-flash', 'replace'],
      ['openrouter', 'xiaomi/mimo-v2', 'replace'],
      // No rule covers GPT-6 or the o series: the reference project's list names GPT-5.
      ['openai', 'gpt-6-sol', 'replace'],
      ['openai', 'o3', 'replace'],
      ['ollama', 'llama3.3', 'replace'],
      ['mock-main', 'mock-model', 'replace'],
    ];
    const prefs = new ModelPreferencesStore();
    prefs.editEngine = true;
    for (const [provider, id, format] of cases) {
      expect(prefs.editFormat({ provider, id }), `${provider}/${id}`).toBe(format);
    }
    // The conservative Tool Profile keeps replacement unless the user chose a format.
    const claude = { provider: 'anthropic', id: 'claude-sonnet-4-5' };
    expect(prefs.editFormat(claude)).toBe('anchored');
    expect(prefs.editFormat(claude, 'low')).toBe('replace');
    prefs.set(
      parsePreferences({ models: { 'anthropic/claude-sonnet-4-5': { editFormat: 'patch' } } }),
    );
    expect(prefs.editFormat(claude, 'low')).toBe('patch');
  });

  it('presents Edit and Read for the format and keeps the names', () => {
    expect(withEditFormat(DEFAULT_PROFILE, 'replace')).toBe(DEFAULT_PROFILE);
    const anchored = withEditFormat(DEFAULT_PROFILE, 'anchored');
    expect(anchored.Edit.name).toBe('Edit');
    expect(anchored.Edit.description).toContain('`12:kq`');
    expect(anchored.Read.description).toContain('two-letter tag');
    const patch = withEditFormat(DEFAULT_PROFILE, 'patch');
    expect(patch.Edit.description).toContain('`@@`');
    expect(patch.Read).toBe(DEFAULT_PROFILE.Read);
  });
});

describe('Edit results for the model', () => {
  const lines = [
    { line: 3, tag: 'ab', text: 'one' },
    { line: 4, tag: 'cd', text: 'two', cut: true },
    { line: 9, tag: 'ef', text: 'nine' },
  ];

  it('renders excerpts as Read shows lines', () => {
    expect(excerptText(lines, true)).toBe('3:ab\tone\n4:cd\ttwo […line cut here]\n…\n9:ef\tnine');
    expect(excerptText(lines.slice(0, 1), false)).toBe('     3\tone');
  });

  it('says what changed, with notes and the new anchors', () => {
    const text = engineText(
      {
        path: '/w/a.ts',
        applied: true,
        message: '1 change(s): 1 line(s) removed, 1 line(s) added.',
        warnings: ['moved'],
        excerpt: lines.slice(0, 1),
      },
      'a.ts',
      'anchored',
    );
    expect(text).toBe(
      'Edited a.ts: 1 change(s): 1 line(s) removed, 1 line(s) added.\n\nNote: moved\n\n' +
        'The changed lines now read (with their anchors):\n3:ab\tone',
    );
    const refused = engineText(
      {
        path: '/w/a.ts',
        applied: false,
        message: 'Edit not applied: no match.',
        rejection: 'noMatch',
        excerpt: lines.slice(0, 1),
      },
      'a.ts',
      'patch',
    );
    expect(refused).toBe('Edit not applied: no match.\n\nCurrent lines of the file:\n     3\tone');
  });
});
