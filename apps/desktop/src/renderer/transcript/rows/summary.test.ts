import type { Item } from '@piarc/protocol';
import { describe, expect, it } from 'vitest';

import { fetchTarget, summarize, targetOf, verbOf } from './summary.js';

const read = (id: string, path: string, status: Item['status'] = 'completed'): Item => ({
  type: 'dynamicToolCall',
  itemId: id,
  status,
  tool: 'Read',
  arguments: { path },
});

const edit = (id: string, added: number, removed: number): Item => ({
  type: 'fileChange',
  itemId: id,
  status: 'completed',
  tool: 'Edit',
  arguments: {},
  path: 'src/a b/中文.ts',
  diff: { path: 'src/a b/中文.ts', added, removed, unified: '', hunks: [] },
});

describe('tool summaries', () => {
  it('names the object of a single call and counts the rest by verb', () => {
    expect(summarize([read('1', 'src/main.ts')]).parts).toEqual([
      { verb: 'read', count: 1, target: 'main.ts' },
    ]);
    const summary = summarize([
      read('1', 'a.ts'),
      read('2', 'b.ts'),
      {
        type: 'dynamicToolCall',
        itemId: '3',
        status: 'failed',
        tool: 'Grep',
        arguments: { pattern: 'TODO' },
      },
      edit('4', 3, 1),
      edit('5', 10, 0),
    ]);
    // Two edits of one file are one edited file; their lines still add up.
    expect(summary.parts).toEqual([
      { verb: 'read', count: 2, target: undefined },
      { verb: 'search', count: 1, target: 'TODO' },
      { verb: 'edit', count: 1, target: '中文.ts' },
    ]);
    expect([summary.added, summary.removed, summary.status]).toEqual([13, 1, 'failed']);
    // Reading the same file twice is reading one file.
    expect(summarize([read('1', 'a.ts'), read('2', 'a.ts')]).parts).toEqual([
      { verb: 'read', count: 1, target: 'a.ts' },
    ]);
  });

  it('names structural searches and rewrites by their pattern (ADR-0149)', () => {
    const call = (id: string, tool: string, pattern: string): Item => ({
      type: 'dynamicToolCall',
      itemId: id,
      status: 'completed',
      tool,
      arguments: { pattern, rewrite: 'x' },
    });
    const grep = call('1', 'AstGrep', 'fetchJson($URL)');
    const rewrite = call('2', 'AstEdit', 'legacy($$$A)');
    expect([verbOf(grep), targetOf(grep)]).toEqual(['search', 'fetchJson($URL)']);
    expect([verbOf(rewrite), targetOf(rewrite)]).toEqual(['refactor', 'legacy($$$A)']);
  });

  it('counts commands and web searches, and leaves thinking out (ADR-0079)', () => {
    const summary = summarize([
      { type: 'reasoning', itemId: 't', status: 'completed', text: 'hmm' },
      {
        type: 'commandExecution',
        itemId: 'c1',
        status: 'completed',
        tool: 'Bash',
        arguments: {},
        command: 'npm test\nnpm run lint',
      },
      {
        type: 'webSearch',
        itemId: 'w1',
        status: 'completed',
        tool: 'WebSearch',
        arguments: {},
        query: 'vite 7 release',
      },
    ] as Item[]);
    expect(summary.parts).toEqual([
      { verb: 'command', count: 1, target: 'npm test' },
      { verb: 'web', count: 1, target: 'vite 7 release' },
    ]);
  });

  it('says what Memory calls did, merging repeated ones (T47)', () => {
    const memory = (id: string, args: Record<string, string>): Item => ({
      type: 'dynamicToolCall',
      itemId: id,
      status: 'completed',
      tool: 'Memory',
      arguments: args,
    });
    expect(
      summarize([
        memory('1', { action: 'save', name: 'build' }),
        memory('2', { action: 'read', name: ' style ' }),
        memory('3', { action: 'read' }),
        memory('4', { action: 'delete', name: 'old' }),
      ]).parts,
    ).toEqual([
      { verb: 'memorySave', count: 1, target: 'build' },
      { verb: 'memoryRead', count: 1, target: 'style' },
      { verb: 'memoryIndex', count: 1, target: 'Memory' },
      { verb: 'memoryDelete', count: 1, target: 'old' },
    ]);
    expect(
      summarize([
        memory('1', { action: 'save', name: 'a' }),
        memory('2', { action: 'save', name: 'b' }),
      ]).parts,
    ).toEqual([{ verb: 'memorySave', count: 2, target: undefined }]);
  });

  it('reports a group in progress while one call runs', () => {
    expect(summarize([read('1', 'a'), read('2', 'b', 'inProgress')]).status).toBe('inProgress');
  });

  it('labels other kinds of calls', () => {
    const fetch: Item = {
      type: 'webFetch',
      itemId: 'f',
      status: 'completed',
      tool: 'WebFetch',
      arguments: {},
      url: 'https://example.com/docs?a=1',
    };
    expect([verbOf(fetch), targetOf(fetch)]).toEqual(['fetch', 'example.com']);
    const mcp: Item = {
      type: 'mcpToolCall',
      itemId: 'm',
      status: 'completed',
      tool: 'mcp__github__search',
      arguments: {},
      server: 'github',
      serverTool: 'search',
    };
    expect([verbOf(mcp), targetOf(mcp)]).toEqual(['mcp', 'github · search']);
  });
});

it('distinguishes search pages on one host and counts repeat attempts', () => {
  const fetch = (itemId: string, query: string): Extract<Item, { type: 'webFetch' }> => ({
    type: 'webFetch',
    tool: 'WebFetch',
    itemId,
    status: 'completed',
    arguments: {},
    url: 'https://html.duckduckgo.com/html/?q=' + query + '&session=not-for-the-label',
  });
  const ordinary = {
    ...fetch('ordinary', ''),
    url: 'https://example.com/docs?page=2&p=password&token=opaque#private',
  };
  expect(fetchTarget(ordinary, true)).toBe('example.com/docs');
  const items = [
    fetch('1', 'agent+harness'),
    fetch('2', '%22harness+engineer%22'),
    fetch('3', 'agent+runtime'),
  ];
  expect(items.map(targetOf)).toEqual([
    'html.duckduckgo.com · agent harness',
    'html.duckduckgo.com · "harness engineer"',
    'html.duckduckgo.com · agent runtime',
  ]);
  expect(summarize(items).parts).toEqual([
    { verb: 'fetch', count: 3, target: 'html.duckduckgo.com' },
  ]);
  expect(summarize([fetch('1', 'agent+harness'), fetch('4', 'agent+harness')]).parts).toEqual([
    { verb: 'fetch', count: 2, target: 'html.duckduckgo.com', repeated: true },
  ]);
});
