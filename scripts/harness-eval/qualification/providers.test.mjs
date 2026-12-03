import { expect, it } from 'vitest';
import { validateRequest } from './providers.mjs';

it('requires the declared tool and its paired result in each actual provider wire', () => {
  const wire = {
    model: 'mock-h15',
    stream: true,
    messages: [
      { role: 'user', content: 'test task' },
      {
        role: 'assistant',
        tool_calls: [
          { id: 'h15_call_1', function: { name: 'Read', arguments: '{"path":"fixture"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'wrong', content: 'synthetic-result' },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'Read',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ],
  };
  const action = {
    name: 'Read',
    args: { path: 'fixture' },
    reply: 'done',
    marker: 'synthetic-result',
  };
  expect(() => {
    validateRequest('openai-completions', wire, 'test task', action, 2);
  }).toThrow('tool-result-mismatch');
  const result = wire.messages[2];
  if (!result) throw new Error('missing-test-result');
  result.tool_call_id = 'h15_call_1';
  expect(() => {
    validateRequest('openai-completions', wire, 'test task', action, 2);
  }).not.toThrow();
  wire.tools = [];
  expect(() => {
    validateRequest('openai-completions', wire, 'test task', action, 2);
  }).toThrow('missing-tool-schema');
});

it('rejects a Gemini result for a different function even with the expected response text', () => {
  const action = {
    name: 'Read',
    args: { path: 'fixture' },
    reply: 'done',
    marker: 'synthetic-result',
  };
  const response = { name: 'Other', response: { output: 'synthetic-result' } };
  const request = {
    contents: [
      { role: 'user', parts: [{ text: 'test task' }] },
      { role: 'model', parts: [{ functionCall: { name: 'Read', args: action.args } }] },
      { role: 'user', parts: [{ functionResponse: response }] },
    ],
    tools: [
      {
        functionDeclarations: [
          {
            name: 'Read',
            parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } },
          },
        ],
      },
    ],
  };
  expect(() => {
    validateRequest('google-generative-ai', request, 'test task', action, 2);
  }).toThrow('tool-result-mismatch');
  response.name = 'Read';
  expect(() => {
    validateRequest('google-generative-ai', request, 'test task', action, 2);
  }).not.toThrow();
});

it('requires the matching Anthropic tool_use_id on the user return', () => {
  const action = {
    name: 'Read',
    args: { path: 'fixture' },
    reply: 'done',
    marker: 'synthetic-result',
  };
  const response = { type: 'tool_result', tool_use_id: 'different', content: 'synthetic-result' };
  const request = {
    model: 'mock-h15',
    stream: true,
    messages: [
      { role: 'user', content: 'test task' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'h15_call_1', name: 'Read', input: action.args }],
      },
      { role: 'user', content: [response] },
    ],
    tools: [
      { name: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
    ],
  };
  expect(() => {
    validateRequest('anthropic-messages', request, 'test task', action, 2);
  }).toThrow('tool-result-mismatch');
  response.tool_use_id = 'h15_call_1';
  expect(() => {
    validateRequest('anthropic-messages', request, 'test task', action, 2);
  }).not.toThrow();
});
