// ADR-0149: `AstGrep` and `AstEdit` forward each call to Core unchanged, and an edit's diffs
// reach the transcript as the call's changes.
import type { AstRunResult } from '@piarc/protocol';
import { describe, expect, it } from 'vitest';

import { toolItem } from '../runtime/items.js';
import type { CoreIo } from '../tools/core-io.js';
import { parseAstRun } from '../tools/core-io.js';
import { CANONICAL_TOOLS, DEFAULT_PROFILE } from '../tools/profile.js';
import { createAstEditTool, createAstGrepTool } from './ast.js';
import { READ_ONLY_TOOLS } from './subagents/definitions.js';
import { CONCURRENCY_SAFE_TOOLS } from './tool-batches.js';

const diff = {
  path: 'src/a.ts',
  added: 1,
  removed: 1,
  unified: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old(x)\n+fresh(x)\n',
  hunks: [],
};

function fakeIo(sent: unknown[], answers: AstRunResult[]): CoreIo {
  const answer = (method: string) => (input: unknown, toolCallId: string) => {
    sent.push({ method, input, toolCallId });
    const next = answers.shift();
    if (next === undefined) throw new Error('no answer');
    return Promise.resolve(next);
  };
  return { astSearch: answer('ast/search'), astEdit: answer('ast/edit') } as unknown as CoreIo;
}

describe('the structural tools', () => {
  it('send AstGrep and AstEdit calls to Core as given', async () => {
    const sent: unknown[] = [];
    const io = fakeIo(sent, [
      { text: '2 matches in 1 file (searched 3 files (TypeScript)).' },
      { text: 'Rewrote 1 match in 1 file.', changes: [diff] },
      { text: 'Nothing was changed: no code matches the pattern.', isError: true },
    ]);
    const grep = createAstGrepTool(DEFAULT_PROFILE.AstGrep, io);
    const edit = createAstEditTool(DEFAULT_PROFILE.AstEdit, io);
    expect([grep.name, edit.name]).toEqual(['AstGrep', 'AstEdit']);
    const found = await grep.execute(
      'g1',
      { pattern: 'old($X)', lang: 'typescript' },
      undefined,
      undefined,
      undefined as never,
    );
    expect(found.content).toEqual([
      { type: 'text', text: '2 matches in 1 file (searched 3 files (TypeScript)).' },
    ]);
    expect(found.isError).toBeUndefined();
    const changed = await edit.execute(
      'e1',
      { pattern: 'old($X)', rewrite: 'fresh($X)', previewId: 'abc123' },
      undefined,
      undefined,
      undefined as never,
    );
    expect(changed.details).toEqual({ fileDiffs: [diff] });
    const none = await edit.execute(
      'e2',
      { pattern: 'gone($X)', rewrite: 'x' },
      undefined,
      undefined,
      undefined as never,
    );
    expect(none.isError).toBe(true);
    expect(none.details).toEqual({});
    expect(sent).toEqual([
      { method: 'ast/search', toolCallId: 'g1', input: { pattern: 'old($X)', lang: 'typescript' } },
      {
        method: 'ast/edit',
        toolCallId: 'e1',
        input: { pattern: 'old($X)', rewrite: 'fresh($X)', previewId: 'abc123' },
      },
      { method: 'ast/edit', toolCallId: 'e2', input: { pattern: 'gone($X)', rewrite: 'x' } },
    ]);
  });

  it('projects an edit as a tool call with its changes', () => {
    const item = toolItem('e1', 'completed', 'AstEdit', { pattern: 'old($X)' }, 'Rewrote', {
      fileDiffs: [diff],
    });
    expect(item).toMatchObject({ type: 'dynamicToolCall', tool: 'AstEdit', changes: [diff] });
  });

  it('reads Core’s answers strictly', () => {
    expect(parseAstRun({ text: 'ok' })).toEqual({ text: 'ok' });
    expect(parseAstRun({ text: 'x', isError: true, changes: [diff] })).toEqual({
      text: 'x',
      isError: true,
      changes: [diff],
    });
    expect(parseAstRun({ text: 1 })).toBeUndefined();
    expect(parseAstRun({ text: 'x', changes: [{ path: 3 }] })).toBeUndefined();
  });

  it('are canonical tools; AstGrep is read-only and may run in parallel', () => {
    expect(CANONICAL_TOOLS).toContain('AstGrep');
    expect(CANONICAL_TOOLS).toContain('AstEdit');
    expect(READ_ONLY_TOOLS).toContain('AstGrep');
    expect(READ_ONLY_TOOLS).not.toContain('AstEdit');
    expect(CONCURRENCY_SAFE_TOOLS.has('AstGrep')).toBe(true);
    expect(CONCURRENCY_SAFE_TOOLS.has('AstEdit')).toBe(false);
  });
});
