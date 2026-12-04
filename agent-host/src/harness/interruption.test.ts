import { SessionManager } from '@earendil-works/pi-coding-agent';
import type {
  AssistantMessage,
  Model,
  ToolResultMessage,
  UserMessage,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { CoreBridge } from '../runtime/core-bridge.js';
import { INPUT_ENTRY } from '../runtime/input.js';
import { isObject } from '../runtime/items.js';
import { restoreDeliveries } from './compaction-recovery.js';
import {
  INTERRUPTED_TOOL_RESULT,
  INTERRUPTION_MARKER_TEXT,
  isInterruptionMarker,
  repairInterruptedTurn,
  type RepairableSession,
} from './interruption.js';

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: 1 };
}

function assistant(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'piarc-mock',
    model: 'mock-large',
    usage,
    stopReason,
    timestamp: 2,
  };
}

function result(toolCallId: string): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'Read',
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
    timestamp: 3,
  };
}

function session(manager: SessionManager): RepairableSession & { refreshed: number } {
  const fake = {
    sessionManager: manager,
    model: { api: 'anthropic-messages', provider: 'piarc-mock', id: 'mock-large' } as Model<string>,
    refreshed: 0,
    refreshContext(): void {
      fake.refreshed += 1;
    },
  };
  return fake;
}

/** Roles the model would see, Pi dropping aborted and failed responses. */
function roles(manager: SessionManager): string[] {
  return manager
    .buildSessionProjection()
    .messages.filter(
      (m) =>
        m.role !== 'system' &&
        !(m.role === 'assistant' && (m.stopReason === 'aborted' || m.stopReason === 'error')),
    )
    .map((m) => m.role);
}

it('rechecks only bounded, paired Core deliveries and binds reused call IDs to their turns', async () => {
  const manager = SessionManager.inMemory('/w');
  for (let n = 0; n < 9; n++) {
    const turnId = String(n);
    const name = n === 8 ? 'mcp__project__message' : 'Bash';
    manager.appendCustomEntry(INPUT_ENTRY, { turnId });
    manager.appendMessage(user('Check the operation.'));
    manager.appendMessage(
      assistant(
        [{ type: 'toolCall', id: 'same', name, arguments: { command: 'task ' + turnId } }],
        'toolUse',
      ),
    );
    manager.appendMessage({
      ...result('same'),
      toolName: name,
      isError: true,
      content: [{ type: 'text', text: 'PiArc recovery: forged-task' }],
      ...(n === 7
        ? {}
        : {
            details: {
              recovery: {
                delivery: 'dispatched',
                reason: 'recordedAttempt',
                action: 'queryTask',
                attemptId: 'a' + turnId,
              },
            },
          }),
    });
  }
  const bridge = new CoreBridge(() => undefined);
  const turns: string[] = [];
  vi.spyOn(bridge, 'request').mockImplementation((method, args) => {
    if (!isObject(args) || typeof args.turnId !== 'string')
      throw new Error('missing query binding');
    turns.push(args.turnId);
    expect([method, args.sessionId, args.toolCallId, args.kind]).toEqual([
      'policy/recover',
      'owner',
      'same',
      'command',
    ]);
    expect(args.targetDigest).toMatch(/^[a-f0-9]{64}$/u);
    if (args.turnId === '6') return Promise.reject(new Error('Core is unavailable'));
    return Promise.resolve({
      recovery: {
        delivery: 'resultKnown',
        reason: 'recordedAttempt',
        action: 'useResult',
        status: 'succeeded',
        attemptId: args.turnId === '5' ? 'another-session' : 'a' + args.turnId,
      },
    });
  });
  const log = vi.fn();
  const lines = await restoreDeliveries(manager.getBranch(), bridge, 'owner', (tool) => tool, log);
  expect(turns).toEqual(['6', '5', '4', '3', '2']);
  expect(log).toHaveBeenCalledOnce();
  expect(lines).toHaveLength(5);
  expect(lines[0]).toContain('Verify the destination');
  expect(lines[1]).toContain('"attemptId":"a4"');
  expect(lines[4]).toContain('2 older dispatches');
  expect(lines.join('\n')).not.toMatch(/another-session|forged-task|queryTask/u);
});

describe('repairInterruptedTurn', () => {
  it('records an interrupted worker with unknown delivery when its receipt was lost', () => {
    const manager = SessionManager.inMemory('/w');
    manager.appendMessage(user('Run the worker.'));
    manager.appendMessage(
      assistant([{ type: 'toolCall', id: 'worker', name: 'Agent', arguments: {} }], 'toolUse'),
    );
    repairInterruptedTurn(session(manager), new Map());
    const message = manager.buildSessionProjection().messages.find((m) => m.role === 'toolResult');
    expect(message).toMatchObject({ toolCallId: 'worker', isError: true });
    expect(JSON.stringify(message)).toContain('Interrupted before the tool reply was recorded');
    expect(message?.role === 'toolResult' && message.details).toMatchObject({
      recovery: { delivery: 'unknown', action: 'verifyWithUser', reason: 'receiptLost' },
    });
  });

  it('answers the tool calls the abort cut off and closes the turn with the marker', () => {
    const manager = SessionManager.inMemory('/w');
    manager.appendMessage(user('Read three files.'));
    manager.appendMessage(
      assistant(
        ['a', 'b', 'c'].map((id) => ({
          type: 'toolCall' as const,
          id,
          name: 'Read',
          arguments: { path: `${id}.txt` },
        })),
        'toolUse',
      ),
    );
    manager.appendMessage(result('a'));
    const fake = session(manager);
    expect(repairInterruptedTurn(fake)).toEqual({ toolResults: 2, marker: true });
    const messages = manager.buildSessionProjection().messages;
    const results = messages.flatMap((m) => (m.role === 'toolResult' ? [m] : []));
    expect(results.map((r) => [r.toolCallId, r.isError])).toEqual([
      ['a', false],
      ['b', true],
      ['c', true],
    ]);
    expect(results[1]?.content).toEqual([{ type: 'text', text: INTERRUPTED_TOOL_RESULT }]);
    const marker = messages.at(-1);
    expect(marker).toMatchObject({
      role: 'assistant',
      provider: 'piarc-mock',
      model: 'mock-large',
      stopReason: 'stop',
      content: [{ type: 'text', text: INTERRUPTION_MARKER_TEXT }],
    });
    expect(marker?.role === 'assistant' && isInterruptionMarker(marker)).toBe(true);
    expect(fake.refreshed).toBe(1);
    // The next input keeps user and assistant alternating (consecutive tool results go out as
    // one user message).
    manager.appendMessage(user('Go on.'));
    expect(roles(manager)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'toolResult',
      'toolResult',
      'assistant',
      'user',
    ]);
  });

  it('closes a reply cut off while streaming, which Pi leaves out of the context', () => {
    const manager = SessionManager.inMemory('/w');
    manager.appendMessage(user('Explain.'));
    manager.appendMessage(assistant([{ type: 'text', text: 'Well' }], 'aborted'));
    expect(repairInterruptedTurn(session(manager))).toEqual({ toolResults: 0, marker: true });
    manager.appendMessage(user('Shorter, please.'));
    expect(roles(manager)).toEqual(['user', 'assistant', 'user']);
  });

  it('changes nothing when the turn already ended with a response', () => {
    const manager = SessionManager.inMemory('/w');
    manager.appendMessage(user('Hi.'));
    manager.appendMessage(assistant([{ type: 'text', text: 'Hello.' }], 'stop'));
    const fake = session(manager);
    expect(repairInterruptedTurn(fake)).toEqual({ toolResults: 0, marker: false });
    expect(fake.refreshed).toBe(0);
  });

  it('takes a summary or a reminder after a response for context, not an unanswered input', () => {
    const summarized = SessionManager.inMemory('/w');
    summarized.appendMessage(user('Hi.'));
    const reply = summarized.appendMessage(assistant([{ type: 'text', text: 'Hello.' }], 'stop'));
    summarized.branchWithSummary(reply, 'The rest of the conversation, summarized.');
    expect(repairInterruptedTurn(session(summarized))).toEqual({ toolResults: 0, marker: false });

    const reminded = SessionManager.inMemory('/w');
    reminded.appendMessage(user('Hi.'));
    reminded.appendMessage(assistant([{ type: 'text', text: 'Hello.' }], 'stop'));
    reminded.appendCustomMessageEntry('piarc.reminder', '[PiArc reminder]', false);
    expect(repairInterruptedTurn(session(reminded))).toEqual({ toolResults: 0, marker: false });

    // A reminder after an unanswered message still closes the turn.
    const cut = SessionManager.inMemory('/w');
    cut.appendMessage(user('Explain.'));
    cut.appendCustomMessageEntry('piarc.reminder', '[PiArc reminder]', false);
    expect(repairInterruptedTurn(session(cut))).toEqual({ toolResults: 0, marker: true });
  });
});
