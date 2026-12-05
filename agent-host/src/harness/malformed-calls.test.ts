import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

import { INVALID_TOOL_NAME, malformedToolName, repairCalls } from './malformed-calls.js';

function assistant(calls: { id: string; name: string }[]): AssistantMessage {
  return {
    role: 'assistant',
    content: calls.map((c) => ({ type: 'toolCall', id: c.id, name: c.name, arguments: {} })),
    api: 'openai-completions',
    provider: 'mock',
    model: 'glm-5.2',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 0,
  };
}

function result(toolCallId: string, toolName: string): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text: `Tool ${toolName} not found` }],
    isError: true,
    timestamp: 0,
  };
}

describe('malformed tool calls', () => {
  it('recognizes names no tool can have', () => {
    expect(malformedToolName('')).toBe(true);
    expect(malformedToolName('   ')).toBe(true);
    expect(malformedToolName('bash\u0000-lc\u0000ls')).toBe(true);
    expect(malformedToolName('cat <<EOF\nhello\nEOF')).toBe(true);
    expect(malformedToolName('x'.repeat(65))).toBe(true);
    expect(malformedToolName(undefined)).toBe(true);
    // Unusual but possible names stay.
    expect(malformedToolName('Read')).toBe(false);
    expect(malformedToolName('mcp__github__create_issue')).toBe(false);
    expect(malformedToolName('server.tool')).toBe(false);
    expect(malformedToolName('x'.repeat(64))).toBe(false);
  });

  it('leaves a clean transcript untouched', () => {
    const messages: AgentMessage[] = [
      assistant([{ id: 'call_1', name: 'Read' }]),
      result('call_1', 'Read'),
    ];
    expect(repairCalls(messages)).toBeUndefined();
  });

  it('renames a malformed call and its result, keeping the pairing', () => {
    const messages: AgentMessage[] = [
      assistant([
        { id: 'call_1', name: '' },
        { id: 'call_2', name: 'Read' },
      ]),
      result('call_1', ''),
      result('call_2', 'Read'),
    ];
    const repair = repairCalls(messages);
    expect(repair).toMatchObject({ names: 1, ids: 0 });
    const [reply, first, second] = repair?.messages ?? [];
    expect(
      reply?.role === 'assistant' && reply.content.map((b) => b.type === 'toolCall' && b.name),
    ).toEqual([INVALID_TOOL_NAME, 'Read']);
    expect(first).toMatchObject({ toolCallId: 'call_1', toolName: INVALID_TOOL_NAME });
    expect(second).toMatchObject({ toolCallId: 'call_2', toolName: 'Read' });
    // The input is not mutated: the session file keeps what the model sent.
    expect(messages[0]).toMatchObject({ content: [{ name: '' }, { name: 'Read' }] });
  });

  it('gives calls without an id a stable id shared with their results, in order', () => {
    const messages: AgentMessage[] = [
      assistant([
        { id: '', name: 'Glob' },
        { id: '', name: 'Grep' },
      ]),
      result('', 'Glob'),
      result('', 'Grep'),
    ];
    const first = repairCalls(messages);
    const again = repairCalls(messages);
    expect(first?.ids).toBe(2);
    const reply = first?.messages[0];
    const ids =
      reply?.role === 'assistant'
        ? reply.content.flatMap((b) => (b.type === 'toolCall' ? [b.id] : []))
        : [];
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(first?.messages[1]).toMatchObject({ toolCallId: ids[0], toolName: 'Glob' });
    expect(first?.messages[2]).toMatchObject({ toolCallId: ids[1], toolName: 'Grep' });
    // Stable across requests, so the provider's prompt cache keeps matching.
    expect(again?.messages).toEqual(first?.messages);
  });
});
