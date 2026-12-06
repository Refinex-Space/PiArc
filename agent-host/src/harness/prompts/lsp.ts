// Model-facing text of the `LSP` tool (ADR-0148). Written for PiArc; after changing it run
// `node scripts/dev/check-prompt-originality.mjs`.
import type { ToolPresentation } from '../../tools/profile.js';

export const LSP_DESCRIPTION =
  "Ask the project's language servers about code: where a symbol is defined, every place it is used, its type and documentation, a file's outline, symbols by name, callers and callees, a file's errors, and the fixes the server offers. " +
  'Point at code with `line` (from 1) and the `symbol` exactly as written on that line (`name#2` for its second occurrence there); `character` (from 1) works instead of `symbol`. ' +
  'Results give workspace-relative paths with line:column and the source line. ' +
  '`rename`, `applyCodeAction` and `moveFile` change files: the server computes the change across the project, PiArc shows every file of it for approval when the permission rules ask, and writes it. Read a changed file again before editing it. ' +
  '`status` lists the servers of this workspace and their state.';

export const LSP_GUIDANCE: Pick<ToolPresentation, 'snippet' | 'guidelines'> = {
  snippet:
    'LSP: definitions, references, types, diagnostics and refactorings from language servers',
  guidelines: [
    'Use LSP to find a definition, the uses of a symbol or its type: unlike a text search it tells apart symbols that share a name.',
    'Rename symbols and move files with LSP rename and moveFile rather than editing each file: the server updates every reference and import.',
    'When an Edit or Write result reports errors from a language server, fix them before moving on.',
  ],
};

/** What an operation's parameter description says. */
export const LSP_PARAMETERS = {
  operation:
    'definition, typeDefinition, implementation, references, hover, documentSymbols, workspaceSymbols, incomingCalls, outgoingCalls, diagnostics, codeActions, applyCodeAction, rename, moveFile or status',
  path: 'The file (any file of the project for workspaceSymbols; not needed for status)',
  line: 'The line, from 1',
  symbol:
    'The symbol as written on that line; name#2 for its second occurrence. Without line: its occurrence in the whole file',
  character: 'The column, from 1, instead of symbol',
  query: 'workspaceSymbols: the name or part of it',
  newName: 'rename: the new name',
  action:
    'applyCodeAction: the title or number of an action listed by codeActions at the same line',
  destination: 'moveFile: the new path',
} as const;
