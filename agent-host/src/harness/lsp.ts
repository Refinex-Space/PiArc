// Code intelligence (ADR-0148): the `LSP` tool and the language-server errors after a write.
//
// Core runs the language servers. The tool forwards each allowed call (`lsp/run`): queries
// answer at once; edits are planned by Core, decided per file and written by Core. After a
// successful Write, Edit or NotebookEdit the extension asks Core for the file's errors
// (`lsp/diagnostics`, only from a server already running for it) and adds them to the result,
// so the model sees what its change broke before the next step.
import {
  defineTool,
  type ExtensionFactory,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { FileDiff } from '@piarc/protocol';
import { Type } from 'typebox';

import { presentationOf } from '../tools/presentation.js';
import type { ToolPresentation } from '../tools/profile.js';
import type { CoreIo } from '../tools/core-io.js';
import { LSP_PARAMETERS } from './prompts/lsp.js';

const OPERATIONS = [
  'definition',
  'typeDefinition',
  'implementation',
  'references',
  'hover',
  'documentSymbols',
  'workspaceSymbols',
  'incomingCalls',
  'outgoingCalls',
  'diagnostics',
  'codeActions',
  'applyCodeAction',
  'rename',
  'moveFile',
  'status',
] as const;

const schema = Type.Object({
  // A string enum: some providers reject `anyOf` of constants.
  operation: Type.Unsafe<(typeof OPERATIONS)[number]>({
    type: 'string',
    enum: [...OPERATIONS],
    description: LSP_PARAMETERS.operation,
  }),
  path: Type.Optional(Type.String({ description: LSP_PARAMETERS.path })),
  line: Type.Optional(Type.Integer({ minimum: 1, description: LSP_PARAMETERS.line })),
  symbol: Type.Optional(Type.String({ description: LSP_PARAMETERS.symbol })),
  character: Type.Optional(Type.Integer({ minimum: 1, description: LSP_PARAMETERS.character })),
  query: Type.Optional(Type.String({ description: LSP_PARAMETERS.query })),
  newName: Type.Optional(Type.String({ description: LSP_PARAMETERS.newName })),
  action: Type.Optional(Type.String({ description: LSP_PARAMETERS.action })),
  destination: Type.Optional(Type.String({ description: LSP_PARAMETERS.destination })),
});

/** What the transcript keeps about a call (`details`). */
export interface LspToolDetails {
  readonly operation: string;
  /** The files an edit changed, each with its diff (`dynamicToolCall.changes`). */
  readonly fileDiffs?: readonly FileDiff[];
}

export function createLspTool(presentation: ToolPresentation, io: CoreIo): ToolDefinition {
  return defineTool<typeof schema, LspToolDetails>({
    ...presentationOf(presentation),
    parameters: schema,
    async execute(toolCallId, params, signal) {
      const result = await io.lspRun(params, toolCallId, signal);
      const changes = result.changes ?? [];
      return {
        content: [{ type: 'text', text: result.text }],
        details: {
          operation: params.operation,
          ...(changes.length === 0 ? {} : { fileDiffs: changes }),
        },
        ...(result.isError === true ? { isError: true } : {}),
      };
    },
  });
}

/** The tools whose successful result gets the file's language-server errors. */
const WRITERS = new Map<string, string>([
  ['Write', 'path'],
  ['Edit', 'path'],
  ['NotebookEdit', 'notebook_path'],
]);

/**
 * Adds a language server's errors to the result of a successful write. `canonical` maps the
 * model-visible tool name to the canonical one.
 */
export function lspDiagnosticsExtension(
  io: CoreIo,
  canonical: (tool: string) => string,
  log: (line: string) => void,
): ExtensionFactory {
  return (pi) => {
    pi.on('tool_result', async (event) => {
      if (event.isError || event.parentToolCallId !== undefined) return undefined;
      const key = WRITERS.get(canonical(event.toolName));
      if (key === undefined) return undefined;
      const input: unknown = event.input;
      const path =
        typeof input === 'object' && input !== null
          ? (input as Record<string, unknown>)[key]
          : undefined;
      if (typeof path !== 'string' || path === '') return undefined;
      try {
        const found = await io.lspDiagnostics(path);
        const text = found.text;
        if (typeof text !== 'string' || text === '') return undefined;
        return { content: [...event.content, { type: 'text', text: `\n${text}` }] };
      } catch (error) {
        log(`lsp/diagnostics failed for ${path}: ${String(error)}`);
        return undefined;
      }
    });
  };
}
