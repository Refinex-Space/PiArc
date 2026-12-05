import type { Api, Model } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import { ModelPreferencesStore, parsePreferences } from '../providers/preferences.js';
import { switchEffects } from './session-models.js';
import type { Workspace } from './workspace.js';

function model(provider: string, id: string, input: ('text' | 'image')[] = ['text', 'image']) {
  return {
    provider,
    id,
    name: id,
    api: 'anthropic-messages',
    baseUrl: 'https://api.example.test',
    reasoning: false,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
  } as unknown as Model<Api>;
}

function workspace(prefs: object = {}): Workspace {
  const preferences = new ModelPreferencesStore();
  preferences.editEngine = true;
  preferences.set(parsePreferences({ models: {}, ...prefs }));
  return { preferences } as unknown as Workspace;
}

type SessionView = Pick<AgentSession, 'model' | 'messages' | 'getContextUsage'>;

function session(current: Model<Api>, tokens: number | null, images = false): SessionView {
  const content = images
    ? [
        { type: 'text', text: 'Look' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ]
    : 'Hello';
  return {
    model: current,
    messages: [{ role: 'user', content, timestamp: 0 }],
    getContextUsage: () => (tokens === null ? undefined : { tokens }),
  } as unknown as SessionView;
}

describe('model switch effects (ADR-0147)', () => {
  const claude = model('anthropic', 'claude-sonnet-5');
  const deepseek = model('deepseek', 'deepseek-v4-pro', ['text']);

  it('lists the harness decisions that change, the images and a compaction due first', () => {
    expect(switchEffects(workspace(), session(claude, 150_000, true), deepseek, 120_000)).toEqual({
      harnessChanges: [{ dimension: 'editFormat', from: 'anchored', to: 'replace' }],
      imagesOmitted: true,
      compactsFirst: true,
    });
  });

  it('says nothing when the target keeps the harness, takes images and has room', () => {
    const other = model('openrouter', 'anthropic/claude-opus-5');
    expect(switchEffects(workspace(), session(claude, 10_000, true), other, 120_000)).toEqual({});
  });

  it('follows the per-model settings: a profile change, images the user turned on', () => {
    const prefs = {
      models: {
        'deepseek/deepseek-v4-pro': { vision: true },
        'anthropic/claude-sonnet-5': { toolProfile: 'conservative' },
      },
    };
    expect(
      switchEffects(workspace(prefs), session(claude, null, true), deepseek, undefined),
    ).toEqual({
      harnessChanges: [{ dimension: 'toolProfile', from: 'conservative', to: 'default' }],
    });
  });
});
