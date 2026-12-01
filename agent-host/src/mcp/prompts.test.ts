import { describe, expect, it } from 'vitest';

import { AhpError } from '../protocol/errors.js';
import { parsePrompts, type McpPrompt, type McpPromptMessage } from './connection.js';
import {
  expandInput,
  expandMcpPrompt,
  promptCommandName,
  promptCommands,
  type PromptSource,
} from './prompts.js';

const greet: McpPrompt = {
  name: 'greet',
  description: 'Greets someone',
  arguments: [
    { name: 'name', required: true },
    { name: 'tone', required: false },
  ],
};

function source(messages: readonly McpPromptMessage[]): PromptSource & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    prompts: () => [{ server: 'docs.v2', prompts: [greet, { name: 'bare', arguments: [] }] }],
    getPrompt: (server, name, args) => {
      calls.push({ server, name, args });
      return Promise.resolve(messages);
    },
  };
}

describe('MCP prompts as commands', () => {
  it('names and describes each prompt with its arguments', () => {
    expect(promptCommandName('docs.v2', 'greet')).toBe('mcp__docs_v2__greet');
    expect(promptCommands(source([]))).toEqual([
      {
        name: 'mcp__docs_v2__greet',
        kind: 'mcpPrompt',
        source: 'mcp',
        description: 'Greets someone',
        argumentHint: '<name> [tone]',
        arguments: ['name', 'tone'],
      },
      {
        name: 'mcp__docs_v2__bare',
        kind: 'mcpPrompt',
        source: 'mcp',
        description: 'bare (docs.v2)',
      },
    ]);
  });

  it('resolves a selected inline prompt once and leaves neighboring prose literal', async () => {
    const pool = source([{ role: 'user', content: { type: 'text', text: 'Fixture context' } }]);
    const command = 'mcp__docs_v2__bare';
    const mention = {
      command,
      source: 'mcp',
      commandKind: 'mcpPrompt',
      start: 2,
      end: command.length + 3,
    };
    const text = '用 /' + command + ' /' + command;
    const value = await expandInput(pool, {
      text,
      mentions: [mention, { ...mention, start: mention.end + 1, end: text.length }],
    });
    expect(value.input).toMatchObject({
      text,
      referenceContext: '/' + command + '\nFixture context',
    });
    expect(pool.calls).toHaveLength(1);
  });

  it('keeps prose touching a selected MCP token outside its identity', async () => {
    const pool = source([
      { role: 'user', content: { type: 'text', text: 'Only the chosen prompt' } },
    ]);
    const command = 'mcp__docs_v2__bare';
    const text = '/' + command + 'more';
    const result = await expandInput(pool, {
      text,
      mentions: [
        { command, commandKind: 'mcpPrompt', source: 'mcp', start: 0, end: command.length + 1 },
      ],
    });
    expect(result.input).toMatchObject({
      text,
      referenceContext: '/' + command + '\nOnly the chosen prompt',
    });
    expect(pool.calls).toHaveLength(1);
  });

  it('expands a typed command with positional arguments', async () => {
    const s = source([{ role: 'user', content: { type: 'text', text: 'Hello Ada' } }]);
    const expanded = await expandMcpPrompt(s, '  /mcp__docs_v2__greet Ada very warm ');
    expect(s.calls).toEqual([
      { server: 'docs.v2', name: 'greet', args: { name: 'Ada', tone: 'very warm' } },
    ]);
    expect(expanded).toEqual({
      text: 'Hello Ada',
      command: {
        name: 'mcp__docs_v2__greet',
        kind: 'mcpPrompt',
        source: 'mcp',
        arguments: 'Ada very warm',
        input: '/mcp__docs_v2__greet Ada very warm',
      },
    });
    expect(await expandMcpPrompt(s, 'not a command')).toBeUndefined();
    expect(await expandMcpPrompt(s, '/compact')).toBeUndefined();
  });

  it('refuses a missing required argument, unknown prompts and non-text content', async () => {
    const s = source([
      { role: 'user', content: { type: 'image', data: 'AA', mimeType: 'image/png' } },
    ]);
    await expect(expandMcpPrompt(s, '/mcp__docs_v2__greet')).rejects.toThrow('needs <name>');
    await expect(expandMcpPrompt(s, '/mcp__docs_v2__nope x')).rejects.toBeInstanceOf(AhpError);
    await expect(expandMcpPrompt(s, '/mcp__docs_v2__bare')).rejects.toThrow(
      'returned image content',
    );
  });

  it('parses prompts/list pages leniently', () => {
    expect(
      parsePrompts({
        prompts: [
          { name: 'a', arguments: [{ name: 'x', required: true }, { bad: 1 }] },
          { description: 'no name' },
        ],
        nextCursor: 'c2',
      }),
    ).toEqual({ prompts: [{ name: 'a', arguments: [{ name: 'x', required: true }] }], next: 'c2' });
    expect(parsePrompts(null)).toEqual({ prompts: [] });
  });
});
