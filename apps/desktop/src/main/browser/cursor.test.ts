// The agent cursor's lifetime (B2.5.1): one run's cursors leave with it, a new document brings
// a shown cursor back.
import { EventEmitter } from 'node:events';

import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

const { hideCursors, showCursor } = await import('./cursor.js');

function page() {
  const emitter = new EventEmitter();
  const scripts: string[] = [];
  const contents = Object.assign(emitter, {
    isDestroyed: () => false,
    executeJavaScriptInIsolatedWorld: (_world: number, [source]: { code: string }[]) => {
      scripts.push(source?.code ?? '');
      return Promise.resolve();
    },
  }) as unknown as WebContents;
  const mode = (n: number) => /"mode":"(\w+)"/u.exec(scripts.at(n) ?? '')?.[1];
  return { contents, emitter, scripts, mode };
}

describe('the agent cursor', () => {
  it('fades the cursors of the run that ended and leaves the others', () => {
    const a = page();
    const b = page();
    showCursor(a.contents, 10, 20, 'Clicking Save', 'run-a');
    showCursor(b.contents, 30, 40, undefined, 'run-b');
    hideCursors('run-a');
    expect(a.mode(-1)).toBe('hide');
    expect(b.mode(-1)).toBe('move');
    hideCursors('run-a');
    expect(a.scripts).toHaveLength(2);
  });

  it('draws a shown cursor again on a new document, and not a hidden one', () => {
    const p = page();
    showCursor(p.contents, 5, 6, 'Typing', 'run-c');
    p.emitter.emit('dom-ready');
    expect(p.mode(-1)).toBe('restore');
    expect(p.scripts.at(-1)).toContain('"label":"Typing"');
    hideCursors('run-c');
    p.emitter.emit('dom-ready');
    expect(p.mode(-1)).toBe('hide');
  });
});
