import { describe, expect, it } from 'vitest';

import { ModelPreferencesStore, parsePreferences } from '../providers/preferences.js';
import { engineText, excerptText } from './edit.js';
import { defaultEditFormat, type EditFormatDefault } from './edit-format.js';
import { withEditFormat } from './edit-presentations.js';
import { DEFAULT_PROFILE } from './profile.js';

const model = { provider: 'zai', id: 'glm-4.6' };

describe('Edit format choice', () => {
  it('uses the per-model setting, then the defaults, then replacement', () => {
    const defaults: EditFormatDefault[] = [
      { pattern: /^zai\/glm-/i, format: 'patch', evidence: 'test' },
    ];
    expect(defaultEditFormat(model, defaults)).toBe('patch');
    expect(defaultEditFormat({ provider: 'x', id: 'y' }, defaults)).toBe('replace');
    expect(defaultEditFormat({ provider: 'local', id: 'my-model' })).toBe('replace');

    const prefs = new ModelPreferencesStore();
    prefs.set(parsePreferences({ models: { 'zai/glm-4.6': { editFormat: 'anchored' } } }));
    // Without Core's edit engine every model gets the replacement format.
    expect(prefs.editFormat(model)).toBe('replace');
    prefs.editEngine = true;
    expect(prefs.editFormat(model)).toBe('anchored');
    expect(prefs.editFormat({ provider: 'zai', id: 'other' })).toBe('replace');
    expect(() => parsePreferences({ models: { a: { editFormat: 'hashline' } } })).toThrow(
      /editFormat/,
    );
  });

  it('routes model families as the default table says', () => {
    const cases: [string, string, string][] = [
      ['anthropic', 'claude-sonnet-4-5', 'anchored'],
      ['openrouter', 'anthropic/claude-haiku-4.5', 'anchored'],
      ['openai', 'gpt-5.2-codex', 'anchored'],
      ['openai-codex', 'gpt-5.3-codex-spark', 'replace'],
      ['google', 'gemini-3-pro', 'anchored'],
      ['xai', 'grok-4.1-fast', 'anchored'],
      ['zai', 'glm-5.2', 'anchored'],
      ['zai', 'glm-4.7', 'anchored'],
      ['zai', 'glm-5.3-flash', 'replace'],
      ['qwen-token-plan-cn', 'qwen3.7-plus', 'anchored'],
      ['qwen-token-plan-cn', 'qwen3.8-flash', 'replace'],
      ['qwen-token-plan-cn', 'kimi-k2.6', 'replace'],
      ['qwen-token-plan-cn', 'deepseek-v4-flash', 'replace'],
      ['qwen-token-plan-cn', 'MiniMax-M2.5', 'replace'],
      ['openrouter', 'stepfun/step-3.7-flash', 'replace'],
      ['openrouter', 'xiaomi/mimo-v2', 'replace'],
      ['ollama', 'llama3.3', 'replace'],
      ['mock-main', 'mock-model', 'replace'],
    ];
    for (const [provider, id, format] of cases) {
      expect(defaultEditFormat({ provider, id }), `${provider}/${id}`).toBe(format);
    }
    // The conservative Tool Profile keeps replacement unless the user chose a format.
    const prefs = new ModelPreferencesStore();
    prefs.editEngine = true;
    const claude = { provider: 'anthropic', id: 'claude-sonnet-4-5' };
    expect(prefs.editFormat(claude)).toBe('anchored');
    expect(prefs.editFormat(claude, true)).toBe('replace');
    prefs.set(
      parsePreferences({ models: { 'anthropic/claude-sonnet-4-5': { editFormat: 'patch' } } }),
    );
    expect(prefs.editFormat(claude, true)).toBe('patch');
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
