import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { InputAttachment } from '@piarc/protocol';
import { describe, expect, it } from 'vitest';

import { projectHistory } from './history.js';
import { INPUT_ENTRY } from './input.js';

const base = (id: string): { id: string; parentId: null; timestamp: string } => ({
  id,
  parentId: null,
  timestamp: '2026-11-18T00:00:00.000Z',
});

function user(id: string, text: string): SessionEntry {
  return {
    ...base(id),
    type: 'message',
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 0 },
  };
}

const image: InputAttachment = {
  kind: 'image',
  name: 'a.png',
  mimeType: 'image/png',
  blob: { path: '/d/sessions/s/attachments/a.png', sha256: 'f'.repeat(64), size: 4 },
};

describe('projectHistory times (ADR-0080)', () => {
  it('gives messages the time their entry was written, and nothing for an unreadable one', () => {
    const items = projectHistory(
      [user('u1', 'Hello'), { ...user('u2', 'Later'), timestamp: 'not a time' }],
      (tool) => tool,
    );
    expect(items.map((entry) => entry.at)).toEqual([
      Date.parse('2026-11-18T00:00:00.000Z'),
      undefined,
    ]);
  });
});

describe('projectHistory with input records', () => {
  it('shows a user message as the user wrote it when its record precedes it', () => {
    const record = {
      text: 'See @a.ts',
      mentions: [{ path: 'a.ts', start: 4, end: 9 }],
      attachments: [image],
    };
    const items = projectHistory(
      [
        { ...base('c1'), type: 'custom', customType: INPUT_ENTRY, data: record },
        user('u1', 'See @a.ts\n\n<attachment name="x.pdf">…</attachment>'),
        user('u2', 'plain'),
      ],
      (tool) => tool,
    );
    expect(items.map((entry) => entry.item)).toEqual([
      { type: 'userMessage', itemId: 'u1', status: 'completed', ...record },
      { type: 'userMessage', itemId: 'u2', status: 'completed', text: 'plain' },
    ]);
  });

  it('recovers steering boundaries from PiArc input records and starts fresh for older inputs', () => {
    const marker = (id: string, turnId: string): SessionEntry => ({
      ...base(id),
      type: 'custom',
      customType: INPUT_ENTRY,
      data: { turnId },
    });
    const history = projectHistory(
      [
        marker('c1', 't1'),
        user('u1', 'Start'),
        marker('c2', 't1'),
        user('u2', 'Also this'),
        marker('c3', 't2'),
        user('u3', 'Next prompt'),
        user('legacy', 'Older unmarked input'),
      ],
      (tool) => tool,
    );
    expect(history.map((entry) => entry.turnId)).toEqual(['t1', 't1', 't2', 'legacy']);
  });

  it('ignores a record that does not match the next user message', () => {
    const items = projectHistory(
      [
        { ...base('c1'), type: 'custom', customType: INPUT_ENTRY, data: { text: 'other' } },
        user('u1', 'mine'),
      ],
      (tool) => tool,
    );
    expect(items[0]?.item).toEqual({
      type: 'userMessage',
      itemId: 'u1',
      status: 'completed',
      text: 'mine',
    });
  });
});

it('recovers process and answer IDs only from a settled turn on the loaded branch', () => {
  const text = (value: string, phase?: string) => ({
    type: 'text',
    text: value,
    ...(phase ? { textSignature: JSON.stringify({ v: 1, id: 'provider-id', phase }) } : {}),
  });
  const response = (id: string, content: unknown[], stopReason: string) =>
    ({
      ...base(id),
      type: 'message',
      message: { role: 'assistant', api: 'openai-responses', stopReason, content },
    }) as SessionEntry;
  const branch: SessionEntry[] = [
    { ...base('start'), type: 'custom', customType: INPUT_ENTRY, data: { turnId: 't' } },
    user('u', 'Check'),
    response(
      'checks',
      [
        text('First result', 'partial_answer'),
        text('Checking', 'commentary'),
        { type: 'toolCall', id: 'r', name: 'Read', arguments: {} },
      ],
      'toolUse',
    ),
    response('result', [text('Final', 'final_answer'), text('Details')], 'stop'),
  ];
  expect(projectHistory(branch, (t) => t).every((x) => !x.work)).toBe(true);
  branch.push({
    ...base('end'),
    type: 'custom',
    customType: 'piarc.completedWork',
    data: { turnId: 't', durationMs: 4200 },
  });
  expect(projectHistory(branch, (t) => t).at(-1)?.work).toEqual({
    progress: ['checks#1'],
    answers: ['result#0', 'result#1'],
    durationMs: 4200,
  });
});
