// T19: one reducer for Core's live notifications and history windows — tool groups, error and
// uncertain rows, the working row and turn state, the queue, undelivered inputs and exchanges.
import type { Item } from '@piarc/protocol';
import { describe, expect, it } from 'vitest';

import { SessionTranscript, WORKING_ROW } from './transcript.js';
import { parseWindow } from './history-window.js';

const S = 's-1';
let seq = 0;

function note(method: string, params: Record<string, unknown>, ts = 1000) {
  seq += 1;
  return { method, params: { sessionId: S, seq, ts, ...params } };
}

const read = (id: string, status: Item['status'] = 'completed'): Item => ({
  type: 'dynamicToolCall',
  itemId: id,
  status,
  tool: 'Read',
  arguments: { path: `${id}.ts` },
});
const bash = (id: string, status: Item['status'] = 'completed'): Item => ({
  type: 'commandExecution',
  itemId: id,
  status,
  tool: 'Bash',
  arguments: {},
  command: 'ls',
});
const edit = (id: string): Item => ({
  type: 'fileChange',
  itemId: id,
  status: 'completed',
  tool: 'Edit',
  arguments: {},
  path: 'a.ts',
});
const text = (id: string, value: string, status: Item['status'] = 'completed'): Item => ({
  type: 'agentMessage',
  itemId: id,
  status,
  text: value,
});
const thought = (id: string): Item => ({
  type: 'reasoning',
  itemId: id,
  status: 'completed',
  text: 'Considering the options.',
});
const user = (id: string, value: string): Item => ({
  type: 'userMessage',
  itemId: id,
  status: 'completed',
  text: value,
});

/** A completed turn as live notifications. */
function liveTurn(turnId: string, items: readonly Item[]) {
  return [
    note('turn/started', { turnId }),
    ...items.flatMap((item) => [
      note('item/started', { turnId, item: { ...item, status: 'inProgress' } }),
      note('item/completed', { turnId, item }),
    ]),
    note('turn/completed', { turnId, status: 'completed' }),
  ];
}

describe('SessionTranscript rows', () => {
  const items = [
    user('u1', 'Fix it'),
    read('r1'),
    read('r2'),
    edit('e1'),
    bash('b1'),
    read('r3'),
    text('m1', 'Done.'),
  ];

  const suggestion: Item = {
    type: 'dynamicToolCall',
    tool: 'SuggestNextSteps',
    itemId: 'next',
    status: 'completed',
    arguments: { suggestions: [{ title: 'Test', prompt: 'Run the tests' }] },
  };

  it('defers suggestions until the turn ends, after its final answer', () => {
    const transcript = new SessionTranscript();
    const events = liveTurn('t1', [
      user('u', 'Fix it'),
      suggestion,
      thought('thinking'),
      text('answer', 'Done'),
    ]);
    transcript.apply(events.slice(0, -1));
    expect(transcript.rowIds()).toEqual(['u', 'thinking', 'answer', WORKING_ROW]);
    transcript.apply(events.slice(-1));
    expect(transcript.rowIds()).toEqual(['u', 'thinking', 'answer', 'next']);
    transcript.apply([note('turn/started', { turnId: 't2' })]);
    expect(transcript.rowIds()).toEqual(['u', 'thinking', 'answer', 'next', WORKING_ROW]);
  });

  it('keeps suggestions at their own turn end when loading legacy history in pages', () => {
    const transcript = new SessionTranscript();
    const entries = [
      user('u1', 'Fix'),
      suggestion,
      text('answer', 'Done'),
      user('u2', 'Thanks'),
    ].map((item) => ({ entryId: item.itemId, item }));
    transcript.load(entries.slice(2), 2);
    transcript.prepend(entries.slice(0, 2), 0);
    expect(transcript.rowIds()).toEqual(['u1', 'answer', 'next', 'u2']);
  });

  it('withholds the last turn suggestions when a reload adopts a running session', () => {
    const transcript = new SessionTranscript();
    transcript.syncStatus('running');
    transcript.load(
      [suggestion, text('answer', 'Done')].map((item) => ({
        entryId: item.itemId,
        turnId: 't1',
        item,
      })),
    );
    expect(transcript.rowIds()).toEqual(['answer', WORKING_ROW]);
    transcript.syncStatus('idle');
    expect(transcript.rowIds()).toEqual(['answer', 'next']);
  });

  it('folds a run of tool calls, commands included, into one group', () => {
    const transcript = new SessionTranscript();
    transcript.apply(liveTurn('t1', items));
    expect(transcript.rowIds()).toEqual(['u1', 'group:r1', 'm1']);
    expect(transcript.row('group:r1')).toEqual({
      kind: 'group',
      id: 'group:r1',
      members: ['r1', 'r2', 'e1', 'b1', 'r3'],
    });
  });

  it('puts the thinking between calls in their group and leaves thinking alone a row', () => {
    const transcript = new SessionTranscript();
    transcript.apply(
      liveTurn('t1', [
        user('u1', 'Fix it'),
        thought('th1'),
        read('r1'),
        thought('th2'),
        bash('b1'),
        thought('th3'),
        text('m1', 'Done.'),
        thought('th4'),
        text('m2', 'And that is all.'),
      ]),
    );
    expect(transcript.rowIds()).toEqual(['u1', 'group:th1', 'm1', 'th4', 'm2']);
    expect(transcript.row('group:th1')).toEqual({
      kind: 'group',
      id: 'group:th1',
      members: ['th1', 'r1', 'th2', 'b1', 'th3'],
    });
  });

  it('shows a history window with the same rows as the live stream', () => {
    const live = new SessionTranscript();
    live.apply(liveTurn('t1', items));
    const history = new SessionTranscript();
    history.load(
      items.map((item) => ({ entryId: 'entry', item })),
      0,
    );
    expect(history.rowIds()).toEqual(live.rowIds());
    expect(history.historyStart()).toBe(0);
    // Earlier history goes in front and joins nothing it should not.
    history.prepend([{ entryId: 'e0', item: text('m0', 'Earlier.') }], 0);
    expect(history.rowIds()[0]).toBe('m0');
  });

  it('keeps the working row last while a turn runs and tracks the turn', () => {
    const transcript = new SessionTranscript();
    transcript.apply([note('turn/started', { turnId: 't1' }, 5000)]);
    expect(transcript.rowIds()).toEqual([WORKING_ROW]);
    expect(transcript.turnInfo()).toMatchObject({ running: true, turnId: 't1', startedAt: 5000 });
    transcript.apply([note('item/started', { turnId: 't1', item: read('r1', 'inProgress') })]);
    expect(transcript.rowIds()).toEqual(['group:r1', WORKING_ROW]);
    expect(transcript.turnInfo().openTools).toEqual(['r1']);
    transcript.apply([
      note('turn/retrying', {
        turnId: 't1',
        attempt: 2,
        maxAttempts: 3,
        delayMs: 5,
        errorMessage: 'x',
      }),
    ]);
    expect(transcript.turnInfo().retry).toEqual({ attempt: 2, max: 3, at: 1000, delayMs: 5 });
    transcript.apply([
      note('turn/usage', {
        turnId: 't1',
        usage: {
          inputTokens: 10,
          outputTokens: 42,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cost: 0,
        },
      }),
      note('item/completed', { turnId: 't1', item: read('r1') }),
      note('item/started', {
        turnId: 't1',
        item: { type: 'contextCompaction', itemId: 'c1', status: 'inProgress' },
      }),
    ]);
    expect(transcript.turnInfo()).toMatchObject({
      retry: undefined,
      openTools: [],
      compacting: true,
      usage: { outputTokens: 42 },
    });
    transcript.apply([note('turn/completed', { turnId: 't1', status: 'completed' })]);
    expect(transcript.rowIds()).toEqual(['group:r1', 'c1']);
    expect(transcript.isRunning()).toBe(false);
  });

  it('adds an error card with Core’s kind and an uncertain card after a restart', () => {
    const transcript = new SessionTranscript();
    transcript.apply([
      note('turn/started', { turnId: 't1' }),
      note('item/completed', { turnId: 't1', item: user('u1', 'Hi') }),
      note('turn/completed', {
        turnId: 't1',
        status: 'failed',
        errorMessage: '401 refused',
        errorKind: 'auth',
        retryable: false,
      }),
      note('turn/started', { turnId: 't2' }),
      note('session/uncertain', { turnId: 't2', method: 'session/prompt' }),
    ]);
    expect(transcript.rowIds()).toEqual(['u1', 'error:t1', 'uncertain:t2']);
    expect(transcript.row('error:t1')).toMatchObject({
      kind: 'error',
      errorKind: 'auth',
      retryable: false,
      message: '401 refused',
    });
    expect(transcript.isRunning()).toBe(false);
    expect(transcript.retryInput('t1')).toEqual({
      kind: 'stored',
      input: { text: 'Hi', mentions: [], attachments: [] },
    });
  });

  it('marks an input Core did not take as undelivered and sends it again in place', () => {
    const transcript = new SessionTranscript();
    transcript.addOptimistic('c1', { text: 'Hello', mentions: [], attachments: [] });
    transcript.markUndelivered('c1', 'offline');
    expect(transcript.row('optimistic:c1')).toMatchObject({
      state: 'undelivered',
      failure: 'offline',
    });
    transcript.markSending('c1');
    transcript.confirm('c1', 't1');
    transcript.apply([note('item/completed', { turnId: 't1', item: user('u1', 'Hello') })]);
    expect(transcript.rowIds()).toEqual(['u1']);
  });

  it('keeps Core’s queue and asks for a reload after lost notifications', () => {
    const transcript = new SessionTranscript();
    transcript.apply([
      note('session/queueChanged', {
        items: [
          { itemId: 'q1', kind: 'steer', text: 'also this' },
          {
            itemId: 'q2',
            kind: 'followUp',
            text: 'then that @a.ts',
            mentions: [{ path: 'src/a.ts', start: 10, end: 15 }, { path: 7 }],
            attachments: [
              {
                kind: 'pdf',
                name: 'a.pdf',
                mimeType: 'application/pdf',
                blob: { path: '/x', sha256: 'f', size: 10 },
                pageCount: 2,
              },
            ],
          },
          { kind: 'bogus' },
        ],
      }),
      note('session/resync', { since: 1, next: 5 }),
    ]);
    // What the band shows, and what "Send now" sends again: the mentions and the stored files.
    expect(transcript.queue()).toEqual([
      {
        itemId: 'q1',
        kind: 'steer',
        text: 'also this',
        attachments: [],
        mentions: [],
        stored: [],
      },
      {
        itemId: 'q2',
        kind: 'followUp',
        text: 'then that @a.ts',
        attachments: [
          { kind: 'pdf', name: 'a.pdf', mimeType: 'application/pdf', size: 10, pageCount: 2 },
        ],
        mentions: [{ path: 'src/a.ts', start: 10, end: 15 }],
        stored: [
          {
            kind: 'pdf',
            name: 'a.pdf',
            mimeType: 'application/pdf',
            blob: { path: '/x', sha256: 'f', size: 10 },
            pageCount: 2,
          },
        ],
      },
    ]);
    expect(transcript.needsReload()).toBe(true);
    transcript.load([]);
    expect(transcript.needsReload()).toBe(false);
  });

  it('finds the rows of an exchange: from a user message to the next', () => {
    const transcript = new SessionTranscript();
    transcript.apply([
      ...liveTurn('t1', items),
      ...liveTurn('t2', [user('u2', 'More'), text('m2', 'Ok')]),
    ]);
    expect(transcript.exchangeOf('m1')).toEqual(['u1', 'group:r1', 'm1']);
    expect(transcript.exchangeOf('m2')).toEqual(['u2', 'm2']);
  });

  it('keeps steering messages in their running turn and separates the next prompt', () => {
    const transcript = new SessionTranscript();
    const first = [user('u1', 'Start'), read('r1'), user('steer', 'Also this'), text('m1', 'Done')];
    const second = [user('u2', 'Next'), text('m2', 'Okay')];
    transcript.apply([...liveTurn('t1', first), ...liveTurn('t2', second)]);
    expect(transcript.exchangeOf('steer')).toEqual(['u1', 'group:r1', 'steer', 'm1']);
    expect(transcript.exchangeOf('m2')).toEqual(['u2', 'm2']);
    const history = new SessionTranscript();
    history.load(
      second.map((item) => ({ entryId: item.itemId, turnId: 't2', item })),
      first.length,
    );
    history.prepend(
      first.map((item) => ({ entryId: item.itemId, turnId: 't1', item })),
      0,
    );
    expect(history.exchangeOf('group:r1')).toEqual(transcript.exchangeOf('steer'));
  });

  it('records when items started and ended (thinking time, command timers)', () => {
    const transcript = new SessionTranscript();
    transcript.apply([
      note('turn/started', { turnId: 't1' }, 1000),
      note(
        'item/started',
        { turnId: 't1', item: { type: 'reasoning', itemId: 'th', status: 'inProgress', text: '' } },
        1000,
      ),
      note('item/reasoning/delta', { turnId: 't1', itemId: 'th', delta: 'hmm' }, 2000),
      note(
        'item/completed',
        {
          turnId: 't1',
          item: { type: 'reasoning', itemId: 'th', status: 'completed', text: 'hmm' },
        },
        4200,
      ),
    ]);
    expect(transcript.row('th')).toMatchObject({
      startedAt: 1000,
      endedAt: 4200,
      item: { text: 'hmm' },
    });
  });
});

describe('Core verification windows', () => {
  const root = { root: S, session: S };
  const command = bash('same-call');
  const receipt = {
    attemptId: 'attempt-1',
    rootSessionId: S,
    sessionId: S,
    turnId: 'turn-1',
    toolCallId: command.itemId,
    kind: 'command',
    status: 'succeeded',
    applicability: 'inputsMatch',
    startedAt: 1000,
    platform: 'macos-aarch64',
    inputPaths: ['selected.test.cjs'],
  };
  const entry = {
    item: command,
    entryId: 'entry-1',
    turnId: 'turn-1',
    verificationId: 'attempt-1',
  };

  const windowOf = (items: unknown[], verification: unknown[], start = 0, owner = root) =>
    parseWindow(JSON.stringify({ start, items, verification }), owner);

  it('accepts only the Core-linked attempt from the exact owner and turn', () => {
    expect(windowOf([entry], [receipt]).items[0]?.receipt?.fact.attemptId).toBe('attempt-1');
    expect(
      windowOf([entry], [{ ...receipt, sessionId: 'other' }]).items[0]?.receipt,
    ).toBeUndefined();
    expect(windowOf([entry], [{ ...receipt, turnId: 'turn-2' }]).items[0]?.receipt).toBeUndefined();
    expect(
      windowOf([{ ...entry, verificationId: undefined }], [receipt]).items[0]?.receipt,
    ).toBeUndefined();
    const spoof = { ...entry, item: { ...command, output: JSON.stringify(receipt) } };
    expect(windowOf([spoof], []).items[0]?.receipt).toBeUndefined();

    const child = { ...receipt, sessionId: 'child', turnId: undefined };
    expect(
      windowOf([entry], [child], 0, { root: S, session: 'child' }).items[0]?.receipt,
    ).toBeDefined();
    expect(
      windowOf([entry], [child], 0, { root: 'other', session: 'child' }).items[0]?.receipt,
    ).toBeUndefined();
    expect(
      windowOf([entry], [child], 0, { root: S, session: 'sibling' }).items[0]?.receipt,
    ).toBeUndefined();
  });

  it('merges paged observations in place and rejects a read after a branch change', () => {
    const transcript = new SessionTranscript();
    const tail = windowOf([{ entryId: 'answer', item: text('answer', 'Passed') }], [], 50);
    transcript.load(tail.items, tail.start);
    const old = windowOf([entry], [receipt], 49);
    transcript.prepend(old.items, old.start);
    const answer = transcript.row('answer');
    const revision = transcript.verificationRevision();
    const stale = windowOf([entry], [{ ...receipt, applicability: 'stale' }], 49);
    transcript.updateVerification(stale.items, revision);
    expect(transcript.verificationRows()[0]?.fact.applicability).toBe('stale');
    expect(transcript.row('answer')).toBe(answer);

    transcript.apply([note('session/branchChanged', {})]);
    transcript.load(tail.items, tail.start);
    transcript.updateVerification(old.items, revision);
    expect(transcript.verificationRows()).toEqual([]);
  });

  it('withdraws current scope on a missing or failed read for the covered page only', () => {
    const transcript = new SessionTranscript();
    const old = windowOf([entry], [receipt], 20);
    transcript.load(old.items, old.start);
    const revision = transcript.verificationRevision();
    transcript.verificationUnavailable(0, 20, revision);
    expect(transcript.verificationRows()[0]?.unavailable).toBeUndefined();
    const withoutReceipt = windowOf([entry], [], 20);
    transcript.updateVerification(withoutReceipt.items, revision);
    expect(transcript.verificationRows()[0]?.unavailable).toBe(true);
    expect(transcript.verificationRows()[0]?.fact.status).toBe('succeeded');
    transcript.updateVerification(old.items, revision);
    expect(transcript.verificationRows()[0]?.unavailable).toBeUndefined();
    transcript.verificationUnavailable(20, 1, revision);
    expect(transcript.verificationRows()[0]?.unavailable).toBe(true);
  });
});

describe('SessionTranscript running state from the session snapshot', () => {
  it('adopts a running turn the window did not see start, and reads the history again', () => {
    const transcript = new SessionTranscript();
    transcript.apply([note('item/completed', { turnId: 't0', item: user('u0', 'Hi') })]);
    expect(transcript.needsReload()).toBe(false);
    transcript.syncStatus('running');
    expect(transcript.turnInfo().running).toBe(true);
    expect(transcript.turnInfo().turnId).toBeUndefined();
    expect(transcript.rowIds()).toContain(WORKING_ROW);
    expect(transcript.needsReload()).toBe(true);
    // The first event naming the turn gives it its id; its end ends the adopted turn.
    transcript.apply([note('item/started', { turnId: 't1', item: read('r1', 'inProgress') })]);
    expect(transcript.turnInfo().turnId).toBe('t1');
    transcript.apply([note('turn/completed', { turnId: 't1', status: 'completed' })]);
    expect(transcript.turnInfo().running).toBe(false);
    expect(transcript.rowIds()).not.toContain(WORKING_ROW);
  });

  it('ends an adopted turn with the snapshot when the window missed its end too', () => {
    const transcript = new SessionTranscript();
    transcript.syncStatus('running');
    transcript.load([], 0);
    transcript.syncStatus('idle');
    expect(transcript.turnInfo().running).toBe(false);
    expect(transcript.needsReload()).toBe(true);
  });

  it('leaves a turn it saw alone and ignores a running snapshot just after the end', () => {
    const transcript = new SessionTranscript();
    transcript.apply([note('turn/started', { turnId: 't1' })]);
    // A late idle snapshot from before this turn does not end a turn the window saw start.
    transcript.syncStatus('idle');
    expect(transcript.turnInfo()).toMatchObject({ running: true, turnId: 't1' });
    transcript.apply([note('turn/completed', { turnId: 't1', status: 'completed' })]);
    // The snapshot that still says running trails the turn's own end: not a new turn.
    transcript.syncStatus('running', performance.now() + 100);
    expect(transcript.turnInfo().running).toBe(false);
    // Long after, a running snapshot is a turn this window missed.
    transcript.syncStatus('running', performance.now() + 10_000);
    expect(transcript.turnInfo().running).toBe(true);
  });

  it('ends a turn it saw start once Core reports it over and the end event was lost', () => {
    const transcript = new SessionTranscript();
    transcript.apply([note('turn/started', { turnId: 't1' })]);
    transcript.syncStatus('idle', performance.now() + 10_000);
    expect(transcript.turnInfo().running).toBe(false);
    expect(transcript.needsReload()).toBe(true);
  });

  it('does not adopt a turn while its own prompt is on its way', () => {
    const transcript = new SessionTranscript();
    transcript.addOptimistic('c1', { text: 'Plan it', mentions: [], attachments: [] });
    transcript.syncStatus('running');
    expect(transcript.turnInfo().running).toBe(false);
    expect(transcript.needsReload()).toBe(false);
  });
});

describe('completed work disclosures', () => {
  const items = [
    user('u', 'Check'),
    read('r'),
    text('note', 'Checking'),
    bash('b', 'failed'),
    text('a', 'Result'),
    text('a2', 'Details'),
  ];
  const work = { progress: ['note'], answers: ['a', 'a2'], durationMs: 1200 };
  const entries = items.map((item) => ({
    item,
    turnId: 't',
    entryId: item.itemId,
    ...(item.itemId === 'a2' ? { work } : {}),
  }));
  const members = (tx: SessionTranscript) =>
    [...tx.completedSections().values()].map((row) => ({
      members: row.members,
      failures: row.failures,
    }));
  const expected = [{ members: ['group:r', 'note', 'group:b'], failures: 1 }];

  it.each(['save', 'delete'])(
    'keeps a persistent Memory %s action reachable from a completed turn',
    (action) => {
      const tx = new SessionTranscript();
      const memory: Item = {
        ...read('m'),
        type: 'dynamicToolCall',
        tool: 'Memory',
        arguments: { action, name: 'build' },
      };
      const changed = [
        user('u', 'Remember this'),
        text('note', 'Keeping a note'),
        memory,
        text('a', 'Done'),
      ];
      tx.apply(liveTurn('t', changed).slice(0, -1));
      tx.apply([
        note('turn/completed', {
          turnId: 't',
          status: 'completed',
          work: { progress: ['note'], answers: ['a'] },
        }),
      ]);
      expect(tx.rowIds()).toContain('group:m');
      expect(
        [...tx.completedSections().values()].flatMap((section) => section.members),
      ).not.toContain('group:m');
    },
  );

  it('waits for a successful turn and keeps both final blocks outside', () => {
    for (const status of ['completed', 'interrupted', 'failed']) {
      const tx = new SessionTranscript();
      tx.apply(liveTurn('t', items).slice(0, -1));
      expect(members(tx)).toEqual([]);
      tx.apply([note('turn/completed', { turnId: 't', status, work })]);
      expect(members(tx)).toEqual(status === 'completed' ? expected : []);
    }
  });

  it('waits for the prefix on paged history and discards receipts on a branch reload', () => {
    const tx = new SessionTranscript();
    tx.load(entries.slice(1), 1);
    expect(members(tx)).toEqual([]);
    tx.prepend(entries.slice(0, 1), 0);
    expect(members(tx)).toEqual(expected);
    tx.load(
      entries.map(({ item, entryId, turnId }) => ({ item, entryId, turnId })),
      0,
    );
    expect(members(tx)).toEqual([]);
  });

  it('keeps user interventions, independent text and actionable cards in order', () => {
    const tx = new SessionTranscript();
    tx.load(
      [
        user('old', 'Start'),
        read('old-read'),
        user('u', 'Clarification'),
        text('note', 'Checking'),
        bash('b'),
        text('partial', 'First result'),
        read('r'),
        { ...read('card'), type: 'dynamicToolCall', tool: 'AskUserQuestion', arguments: {} },
        read('single'),
        text('a', 'Answer'),
      ].map((item) => ({
        entryId: item.itemId,
        turnId: 't',
        item,
        ...(item.itemId === 'a' ? { work: { progress: ['note'], answers: ['a'] } } : {}),
      })),
    );
    expect(members(tx)).toEqual([{ members: ['note', 'group:b'], failures: 0 }]);
  });
});
