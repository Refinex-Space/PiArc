import path from 'node:path';

import { prepareBranchEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

import { branchFileFacts, compactedFileFacts, priorFileFacts } from './compaction-file-facts.js';
import { INTERRUPTED_TOOL_RESULT } from './interruption.js';

const cwd = path.resolve('test workspace');
const canonical = (name: string) => (name === 'open_file' ? 'Read' : name);

function call(id: string, name: string, file: string) {
  return { type: 'toolCall' as const, id, name, arguments: { path: file } };
}

function assistant(
  manager: SessionManager,
  calls: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'toolUse',
) {
  return manager.appendMessage({
    role: 'assistant',
    api: 'anthropic-messages',
    provider: 'test',
    model: 'test',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    content: calls,
    stopReason,
    timestamp: Date.now(),
  });
}

function result(
  manager: SessionManager,
  id: string,
  toolName: string,
  details: ToolResultMessage['details'],
  isError = false,
  text = 'Result.',
) {
  const message: ToolResultMessage = {
    role: 'toolResult',
    toolCallId: id,
    toolName,
    isError,
    content: [{ type: 'text', text }],
    timestamp: Date.now(),
    ...(details === undefined ? {} : { details }),
  };
  return manager.appendMessage(message);
}

function nextTurn(manager: SessionManager) {
  return manager.appendMessage({ role: 'user', content: 'Continue.', timestamp: Date.now() });
}

describe('compaction file facts', () => {
  it('pairs reverse-order results by tool ID and canonical name across a cut', () => {
    const manager = SessionManager.inMemory(cwd);
    assistant(manager, [
      call('a', 'open_file', 'z 空格.txt'),
      call('b', 'open_file', 'failed.txt'),
    ]);
    const kept = result(manager, 'b', 'Read', { fileOperationPath: 'failed.txt' }, true);
    result(manager, 'a', 'Read', { fileOperationPath: 'z 空格.txt' });
    assistant(manager, [call('after', 'Write', 'kept.txt')]);
    result(manager, 'after', 'Write', { fileOperationPath: 'kept.txt' });
    expect(compactedFileFacts(manager.getBranch(), kept, canonical, cwd)).toEqual({
      fileFactsVersion: 1,
      readFiles: ['z 空格.txt'],
      modifiedFiles: [],
    });
  });

  it('leaves failed, interrupted, unpaired, mismatched and ambiguous operations unconfirmed', () => {
    const manager = SessionManager.inMemory(cwd);
    assistant(manager, [call('ok', 'Write', 'ok.txt'), call('failure', 'Edit', 'ok.txt')]);
    result(manager, 'ok', 'Write', { fileOperationPath: 'ok.txt' });
    result(manager, 'failure', 'Edit', undefined, true);
    assistant(manager, [
      call('cancelled', 'Edit', 'cancelled.txt'),
      call('wrong-tool', 'Edit', 'wrong.txt'),
      call('in-flight', 'Write', 'pending.txt'),
      call('reused-id', 'Write', 'old-call.txt'),
      call('duplicate', 'Write', 'first-duplicate.txt'),
      call('duplicate', 'Write', 'second-duplicate.txt'),
    ]);
    result(manager, 'cancelled', 'Edit', undefined, true, INTERRUPTED_TOOL_RESULT);
    result(manager, 'wrong-tool', 'Write', { fileOperationPath: 'wrong.txt' });
    result(manager, 'duplicate', 'Write', { fileOperationPath: 'second-duplicate.txt' });
    assistant(manager, [call('reused-id', 'Write', 'aborted-call.txt')], 'aborted');
    result(manager, 'reused-id', 'Write', { fileOperationPath: 'aborted-call.txt' });
    const kept = nextTurn(manager);
    expect(compactedFileFacts(manager.getBranch(), kept, canonical, cwd)).toEqual({
      fileFactsVersion: 1,
      readFiles: [],
      modifiedFiles: ['ok.txt'],
      incompleteFileHistory: true,
    });
  });

  it('revalidates old compaction metadata against same-branch receipts and leaves its text intact', () => {
    const manager = SessionManager.inMemory(cwd);
    assistant(manager, [call('legacy-read', 'Read', 'requested.txt')]);
    result(manager, 'legacy-read', 'Read', undefined);
    assistant(manager, [call('old-edit', 'Edit', 'requested.txt')]);
    result(manager, 'old-edit', 'Edit', {
      fileDiff: { path: 'actual.txt', added: 1, removed: 1, unified: '', hunks: [] },
    });
    const kept = nextTurn(manager);
    const prior = manager.appendCompaction('Old summary with a claimed edit.', kept, 10, {
      readFiles: ['requested.txt'],
      modifiedFiles: ['requested.txt', 'phantom.txt'],
    });
    const nextCut = nextTurn(manager);
    expect(compactedFileFacts(manager.getBranch(), nextCut, canonical, cwd)).toEqual({
      fileFactsVersion: 1,
      readFiles: [],
      modifiedFiles: ['actual.txt'],
      incompleteFileHistory: true,
    });
    expect(manager.getEntry(prior)).toMatchObject({ summary: 'Old summary with a claimed edit.' });
  });

  it('retains versioned facts with a pruned prefix and does not mine a legacy sibling summary', () => {
    const manager = SessionManager.inMemory(cwd);
    const start = nextTurn(manager);
    const oldCompaction = manager.appendCompaction('Previous summary.', null, 10, {
      fileFactsVersion: 1,
      readFiles: ['carry.txt'],
      modifiedFiles: ['written.txt'],
    });
    assistant(manager, [call('other', 'Write', 'sibling.txt')]);
    result(manager, 'other', 'Write', { fileOperationPath: 'sibling.txt' });
    manager.branchWithSummary(oldCompaction, 'Older sibling summary.', {
      modifiedFiles: ['sibling.txt'],
    });
    const branch = manager.getBranch();
    const historical = branch.find((entry) => entry.type === 'branch_summary');
    expect(historical).toBeDefined();
    if (historical === undefined) return;
    expect(priorFileFacts(historical, branch, canonical, cwd)).toEqual({
      fileFactsVersion: 1,
      readFiles: [],
      modifiedFiles: [],
      incompleteFileHistory: true,
    });
    const nextCut = nextTurn(manager);
    expect(compactedFileFacts(manager.getBranch(), nextCut, canonical, cwd)).toEqual({
      fileFactsVersion: 1,
      readFiles: ['carry.txt'],
      modifiedFiles: ['written.txt'],
      incompleteFileHistory: true,
    });
    expect(branch[0]?.id).toBe(start);
  });

  it('uses receipts outside a branch slice without attributing calls owned by another slice', () => {
    const manager = SessionManager.inMemory(cwd);
    assistant(manager, [call('before', 'Write', 'outside.txt')]);
    result(manager, 'before', 'Write', { fileOperationPath: 'outside.txt' });
    const inside = assistant(manager, [call('inside', 'Edit', 'within.txt')]);
    result(manager, 'inside', 'Edit', { fileOperationPath: 'within.txt' });
    const branch = manager.getBranch();
    const entries = branch.filter((entry) => entry.id === inside);
    const { messages } = prepareBranchEntries(entries);
    expect(branchFileFacts(branch, entries, messages, canonical, cwd).modifiedFiles).toEqual([
      'within.txt',
    ]);
  });
});
