import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { describe, expect, it } from 'vitest';

import {
  HARNESS_RULES,
  matches,
  resolveHarness,
  ruleFor,
  type Dimension,
} from './harness-policy.js';
import { identify, type ModelIdentity } from './identity.js';
import { isBuiltinProvider } from './preferences.js';

/** The id prefix of each dimension's rules. */
const PREFIX: Readonly<Record<Dimension, string>> = { editFormat: 'edit' };

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function catalogIdentities(): { key: string; identity: ModelIdentity }[] {
  return getBuiltinProviders().flatMap((provider) =>
    getBuiltinModels(provider).map((model) => ({
      key: `${provider}/${model.id}`,
      identity: identify(model, isBuiltinProvider),
    })),
  );
}

describe('harness rules (ADR-0147)', () => {
  it('each have a unique id and stated evidence', () => {
    const ids = HARNESS_RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of HARNESS_RULES) {
      expect(rule.id, rule.id).toMatch(/^[a-z][a-z0-9.-]*$/);
      expect(rule.id.startsWith(`${PREFIX[rule.dimension]}.`), rule.id).toBe(true);
      expect(rule.evidence.source.trim(), rule.id).not.toBe('');
      expect(['measured', 'documented', 'reference', 'inferred']).toContain(
        rule.evidence.validation,
      );
    }
  });

  it('cite a committed report when they claim a PiArc measurement', () => {
    for (const rule of HARNESS_RULES.filter((r) => r.evidence.validation === 'measured')) {
      const report = /docs\/research\/[\w./-]+\.md/.exec(rule.evidence.source)?.[0];
      expect(report, rule.id).toBeDefined();
      expect(existsSync(path.join(repo, report ?? '')), rule.id).toBe(true);
    }
  });

  it('each decide at least one catalog model (none is shadowed by an earlier rule)', () => {
    const models = catalogIdentities();
    for (const rule of HARNESS_RULES) {
      const decided = models.filter(
        ({ identity }) => ruleFor(identity, rule.dimension)?.id === rule.id,
      );
      expect(decided.length, `${rule.id} decides no built-in model`).toBeGreaterThan(0);
    }
  });

  it('match on identity fields, with version bounds', () => {
    const glm = (version: number[], variants: string[] = []): ModelIdentity => ({
      vendor: 'zhipu',
      family: 'glm',
      version,
      variants,
      snapshot: undefined,
      name: 'glm',
      host: 'vendor',
    });
    expect(matches(glm([5, 3]), { family: ['glm'], version: [5, 3] })).toBe(true);
    expect(matches(glm([5, 3, 1]), { family: ['glm'], version: [5, 3] })).toBe(true);
    expect(matches(glm([5, 4]), { family: ['glm'], version: [5, 3] })).toBe(false);
    expect(matches(glm([4]), { minVersion: [4], belowVersion: [6] })).toBe(true);
    expect(matches(glm([6]), { minVersion: [4], belowVersion: [6] })).toBe(false);
    // A rule with a release bound never covers a name without a release.
    expect(matches(glm([]), { minVersion: [4] })).toBe(false);
    expect(matches(glm([5, 3], ['flash']), { variants: ['flash'] })).toBe(true);
    expect(matches(glm([5, 3]), { hosts: ['custom'] })).toBe(false);
  });

  it('resolve with the precedence user > endpoint > dependency > rule > default', () => {
    const identity = identify({ provider: 'anthropic', id: 'claude-sonnet-5' }, isBuiltinProvider);
    const base = { identity, catalogReliability: 'verified' as const, editEngine: true };
    expect(resolveHarness(base)).toMatchObject({
      toolReliability: { value: 'verified', source: 'catalog' },
      toolProfile: { value: 'default', source: 'default' },
      editFormat: {
        value: 'anchored',
        source: 'rule',
        rule: 'edit.anchored.claude',
        validation: 'reference',
      },
    });
    // Core says the endpoint is a keyless local server: conservative, and replacement with it.
    expect(resolveHarness({ ...base, endpointReliability: 'low' })).toMatchObject({
      toolReliability: { value: 'low', source: 'endpoint' },
      toolProfile: { value: 'conservative', source: 'endpoint' },
      editFormat: { value: 'replace', source: 'dependency' },
    });
    // The user's settings beat both.
    expect(
      resolveHarness({
        ...base,
        endpointReliability: 'low',
        userProfile: 'default',
        userEditFormat: 'patch',
      }),
    ).toMatchObject({
      toolProfile: { value: 'default', source: 'user' },
      editFormat: { value: 'patch', source: 'user' },
    });
    // Without Core's edit engine nothing but replacement can run, whatever was chosen.
    expect(
      resolveHarness({ ...base, editEngine: false, userEditFormat: 'patch' }).editFormat,
    ).toEqual({ value: 'replace', source: 'dependency' });
    // An unknown model gets the defaults.
    const unknown = identify(
      { provider: 'corp', id: 'house-7', baseUrl: 'https://ai.example.com' },
      isBuiltinProvider,
    );
    expect(
      resolveHarness({ ...base, identity: unknown, catalogReliability: 'unknown' }),
    ).toMatchObject({
      toolProfile: { value: 'default', source: 'default' },
      editFormat: { value: 'replace', source: 'default' },
    });
  });
});
