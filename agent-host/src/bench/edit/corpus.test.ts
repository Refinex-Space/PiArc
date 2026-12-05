import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { applyChange, loadCorpus } from './corpus.js';
import { diffLines, linesOf, oracle } from './oracle.js';

const root = fileURLToPath(new URL('../../../../tests/edit-bench', import.meta.url));

describe('edit benchmark corpus', () => {
  it('loads every task with changes that apply as specified', () => {
    const tasks = loadCorpus(root);
    expect(tasks.length).toBe(30);
    expect(new Set(tasks.map((t) => t.id)).size).toBe(tasks.length);
    for (const task of tasks) {
      expect(task.expected, task.id).not.toBe(task.base);
      if (task.variant?.crlf === true) expect(task.base).toContain('\r\n');
      if (task.variant?.noFinalNewline === true) expect(task.base.endsWith('\n')).toBe(false);
    }
  });

  it('refuses a change that is missing or ambiguous', () => {
    expect(() => applyChange('a a', { find: 'a', replace: 'b' }, false)).toThrow(/2 matches/);
    expect(applyChange('a a', { find: 'a', replace: 'b', nth: 2 }, false)).toBe('a b');
    expect(applyChange('x\r\ny', { find: 'x\ny', replace: 'z' }, true)).toBe('z');
  });

  it('diffs lines into hunks that rebuild the expected file', () => {
    for (const task of loadCorpus(root)) {
      const old = linesOf(task.base);
      const hunks = diffLines(old, linesOf(task.expected));
      const rebuilt = [...old];
      for (const hunk of [...hunks].reverse())
        rebuilt.splice(hunk.start, hunk.removed, ...hunk.added);
      expect(rebuilt, task.id).toEqual(linesOf(task.expected));
    }
  });

  it('writes careful payloads in each format', () => {
    const text = 'a\nb\nc\n';
    const hunks = diffLines(linesOf(text), linesOf('a\nB\nc\n'));
    expect(oracle('replace', 't', text, hunks)).toEqual({
      path: 't',
      edits: [{ oldText: 'b', newText: 'B' }],
    });
    const anchored = oracle('anchored', 't', text, hunks);
    expect(JSON.stringify(anchored.edits)).toMatch(
      /^\[\{"op":"replace","start":"2:[a-z]{2}","text":"B"\}\]$/,
    );
    expect(oracle('patch', 't', text, hunks).patch).toBe('@@\n a\n-b\n+B\n c\n');
  });
});
