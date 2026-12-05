import { SessionManager } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import { resolveHarness } from '../providers/harness-policy.js';
import { identify } from '../providers/identity.js';
import { isBuiltinProvider } from '../providers/preferences.js';
import {
  describeHarness,
  MODEL_HARNESS_ENTRY,
  noteModelHarness,
  recordedHarness,
} from './model-harness.js';

function harnessOf(provider: string, id: string, userEditFormat?: 'patch') {
  return resolveHarness({
    identity: identify({ provider, id }, isBuiltinProvider),
    catalogReliability: 'verified',
    editEngine: true,
    ...(userEditFormat === undefined ? {} : { userEditFormat }),
  });
}

describe('model harness record (ADR-0147)', () => {
  it('records the harness on the branch only when it changes', () => {
    const manager = SessionManager.inMemory('/w');
    const claude = harnessOf('anthropic', 'claude-sonnet-5');
    expect(noteModelHarness(manager, 'anthropic/claude-sonnet-5', claude)).toBe(true);
    expect(noteModelHarness(manager, 'anthropic/claude-sonnet-5', claude)).toBe(false);
    expect(recordedHarness(manager.getBranch())).toMatchObject({
      model: 'anthropic/claude-sonnet-5',
      identity: { family: 'claude', version: '5', host: 'vendor' },
      decisions: {
        editFormat: {
          value: 'anchored',
          source: 'rule',
          rule: 'edit.anchored.claude',
          validation: 'reference',
        },
        toolProfile: { value: 'default', source: 'default' },
      },
    });
    // A user setting changes a decision: a new record.
    expect(
      noteModelHarness(
        manager,
        'anthropic/claude-sonnet-5',
        harnessOf('anthropic', 'claude-sonnet-5', 'patch'),
      ),
    ).toBe(true);
    const records = manager
      .getBranch()
      .filter((entry) => entry.type === 'custom' && entry.customType === MODEL_HARNESS_ENTRY);
    expect(records).toHaveLength(2);
  });

  it('describes the identity and every decision with its source for the log', () => {
    expect(describeHarness(harnessOf('zai', 'glm-5.3-flash'))).toBe(
      'model harness: glm 5.3 flash (vendor); reliability verified (catalog); ' +
        'profile default (default); edit replace (rule edit.replace.glm-5.3-flash, reference)',
    );
  });
});
