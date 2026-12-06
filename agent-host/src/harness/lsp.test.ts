// ADR-0148: the `LSP` tool forwards each call to Core, keeps an edit's diffs for the transcript,
// and a write's result gets the file's new language-server errors.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { LspRunResult } from '@piarc/protocol';
import { describe, expect, it } from 'vitest';

import { parseLspDiagnostics, parseLspRun, parseLspStatus } from '../tools/core-io.js';
import type { CoreIo } from '../tools/core-io.js';
import { DEFAULT_PROFILE } from '../tools/profile.js';
import { toolItem } from '../runtime/items.js';
import { createLspTool, lspDiagnosticsExtension } from './lsp.js';

const diff = {
  path: 'src/a.ts',
  added: 1,
  removed: 1,
  unified: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
  hunks: [],
};

describe('the LSP tool', () => {
  it('sends the call to Core and keeps the files an edit changed', async () => {
    const sent: unknown[] = [];
    const answers: LspRunResult[] = [
      { text: '2 references in 2 files' },
      { text: 'Renamed `a` to `b`: 1 file changed.', changes: [diff] },
      { text: 'No language server handles README.md.', isError: true },
    ];
    const io = {
      lspRun: (input: unknown, toolCallId: string) => {
        sent.push({ input, toolCallId });
        const answer = answers.shift();
        if (answer === undefined) throw new Error('no answer');
        return Promise.resolve(answer);
      },
    } as unknown as CoreIo;
    const tool = createLspTool(DEFAULT_PROFILE.LSP, io);
    expect(tool.name).toBe('LSP');
    const run = (id: string, params: Record<string, unknown>) =>
      tool.execute(id, params, undefined, undefined, undefined as never);
    const found = await run('c1', {
      operation: 'references',
      path: 'src/a.ts',
      line: 3,
      symbol: 'a',
    });
    expect(found.content).toEqual([{ type: 'text', text: '2 references in 2 files' }]);
    expect(found.details).toEqual({ operation: 'references' });
    const renamed = await run('c2', {
      operation: 'rename',
      path: 'src/a.ts',
      line: 1,
      symbol: 'a',
      newName: 'b',
    });
    expect(renamed.details).toEqual({ operation: 'rename', fileDiffs: [diff] });
    const missing = await run('c3', { operation: 'hover', path: 'README.md', line: 1 });
    expect(missing.isError).toBe(true);
    expect(sent).toEqual([
      {
        toolCallId: 'c1',
        input: { operation: 'references', path: 'src/a.ts', line: 3, symbol: 'a' },
      },
      {
        toolCallId: 'c2',
        input: { operation: 'rename', path: 'src/a.ts', line: 1, symbol: 'a', newName: 'b' },
      },
      { toolCallId: 'c3', input: { operation: 'hover', path: 'README.md', line: 1 } },
    ]);
  });

  it('projects an edit as a tool call with its changes', () => {
    const item = toolItem('c2', 'completed', 'LSP', { operation: 'rename' }, 'Renamed', {
      operation: 'rename',
      fileDiffs: [diff],
    });
    expect(item).toMatchObject({ type: 'dynamicToolCall', tool: 'LSP', changes: [diff] });
  });

  it('reads Core’s answers strictly', () => {
    expect(parseLspStatus({ available: true, servers: [] })).toEqual({
      available: true,
      servers: [],
    });
    expect(parseLspStatus({ available: 'yes', servers: [] })).toBeUndefined();
    expect(parseLspRun({ text: 'x', changes: [diff] })).toEqual({ text: 'x', changes: [diff] });
    expect(parseLspRun({ text: 'x', changes: [{ path: 1 }] })).toBeUndefined();
    expect(parseLspRun({ isError: true })).toBeUndefined();
    expect(parseLspDiagnostics({})).toEqual({});
    expect(parseLspDiagnostics({ text: 'e', errors: 1, warnings: 0 })).toEqual({
      text: 'e',
      errors: 1,
      warnings: 0,
    });
    expect(parseLspDiagnostics({ text: 3 })).toBeUndefined();
  });
});

describe('errors after a write', () => {
  type Handler = (event: Record<string, unknown>) => Promise<{ content: unknown[] } | undefined>;

  const install = (answer: { text?: string }) => {
    const asked: string[] = [];
    let handler: Handler | undefined;
    const io = {
      lspDiagnostics: (path: string) => {
        asked.push(path);
        return Promise.resolve(answer);
      },
    } as unknown as CoreIo;
    const pi = {
      on: (event: string, h: Handler) => {
        if (event === 'tool_result') handler = h;
      },
    } as unknown as ExtensionAPI;
    void lspDiagnosticsExtension(
      io,
      (t) => (t === 'edit_file' ? 'Edit' : t),
      () => undefined,
    )(pi);
    if (handler === undefined) throw new Error('no handler');
    return { asked, handler };
  };

  it('adds the server’s errors to a successful write of the file', async () => {
    const { asked, handler } = install({
      text: 'TypeScript reports 1 error in src/a.ts:\n3:7 error x',
    });
    const result = await handler({
      toolName: 'edit_file',
      input: { path: 'src/a.ts' },
      content: [{ type: 'text', text: 'Edited src/a.ts' }],
      isError: false,
    });
    expect(asked).toEqual(['src/a.ts']);
    expect(result?.content).toEqual([
      { type: 'text', text: 'Edited src/a.ts' },
      { type: 'text', text: '\nTypeScript reports 1 error in src/a.ts:\n3:7 error x' },
    ]);
  });

  it('leaves failed writes, other tools and clean files alone', async () => {
    const { asked, handler } = install({});
    const content = [{ type: 'text', text: 'x' }];
    expect(
      await handler({ toolName: 'Write', input: { path: 'a.ts' }, content, isError: false }),
    ).toBeUndefined();
    expect(
      await handler({ toolName: 'Write', input: { path: 'b.ts' }, content, isError: true }),
    ).toBeUndefined();
    expect(
      await handler({ toolName: 'Read', input: { path: 'c.ts' }, content, isError: false }),
    ).toBeUndefined();
    expect(
      await handler({
        toolName: 'NotebookEdit',
        input: { notebook_path: 'n.ipynb' },
        content,
        isError: false,
      }),
    ).toBeUndefined();
    expect(asked).toEqual(['a.ts', 'n.ipynb']);
  });
});
