import { SessionManager } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import { EDIT_FORMAT_ENTRY, noteEditFormat, recordedEditFormat } from './edit-format.js';
import { Reminders } from './reminders.js';

function assistantEdit(manager: SessionManager): void {
  manager.appendMessage({
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'call-1',
        name: 'Edit',
        arguments: { path: 'a', edits: [{ oldText: 'x', newText: 'y' }] },
      },
    ],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'm',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: Date.now(),
  });
}

describe('Edit format on the branch', () => {
  it('records the first format quietly and tells a change once', () => {
    const manager = SessionManager.inMemory();
    const reminders = new Reminders();
    noteEditFormat(manager, reminders, 'anchored');
    expect(reminders.has('editFormat')).toBe(false);
    expect(recordedEditFormat(manager.getBranch())).toBe('anchored');
    noteEditFormat(manager, reminders, 'anchored');
    expect(
      manager.getBranch().filter((e) => e.type === 'custom' && e.customType === EDIT_FORMAT_ENTRY),
    ).toHaveLength(1);
    noteEditFormat(manager, reminders, 'patch');
    const queued = reminders.takeAll();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.type).toBe('editFormat');
    expect(queued[0]?.text).toContain('now takes a `patch`');
    expect(recordedEditFormat(manager.getBranch())).toBe('patch');
  });

  it('treats a branch with Edit calls but no record as the replacement format', () => {
    const manager = SessionManager.inMemory();
    assistantEdit(manager);
    expect(recordedEditFormat(manager.getBranch())).toBe('replace');
    const reminders = new Reminders();
    noteEditFormat(manager, reminders, 'anchored');
    expect(reminders.takeAll()[0]?.text).toContain('`oldText` copied from the file');
  });
});
