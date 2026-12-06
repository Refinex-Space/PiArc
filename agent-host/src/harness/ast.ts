// Structural search and rewriting (ADR-0149): the `AstGrep` and `AstEdit` tools.
//
// Core parses the files and matches the patterns; these tools forward each allowed call
// (`ast/search`, `ast/edit`) and give back Core's text. An edit is planned, decided per file
// (one card for all of them when the rules ask) and written by Core; its per-file diffs go to
// `details.fileDiffs`, which `items.ts` projects as the call's `changes`.
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { FileDiff } from '@piarc/protocol';
import { Type } from 'typebox';

import type { CoreIo } from '../tools/core-io.js';
import { presentationOf } from '../tools/presentation.js';
import type { ToolPresentation } from '../tools/profile.js';
import { AST_PARAMETERS } from './prompts/ast.js';

const scope = {
  path: Type.Optional(Type.String({ description: AST_PARAMETERS.path })),
  glob: Type.Optional(Type.String({ description: AST_PARAMETERS.glob })),
  lang: Type.Optional(Type.String({ description: AST_PARAMETERS.lang })),
  selector: Type.Optional(Type.String({ description: AST_PARAMETERS.selector })),
};

const grepSchema = Type.Object({
  pattern: Type.String({ description: AST_PARAMETERS.pattern }),
  ...scope,
  rewrite: Type.Optional(Type.String({ description: AST_PARAMETERS.previewRewrite })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: AST_PARAMETERS.offset })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: AST_PARAMETERS.limit })),
});

const editSchema = Type.Object({
  pattern: Type.String({ description: AST_PARAMETERS.pattern }),
  rewrite: Type.String({ description: AST_PARAMETERS.rewrite }),
  ...scope,
  previewId: Type.Optional(Type.String({ description: AST_PARAMETERS.previewId })),
});

/** What the transcript keeps about an `AstEdit` call (`details`). */
export interface AstEditDetails {
  /** The files the edit changed, each with its diff (`dynamicToolCall.changes`). */
  readonly fileDiffs?: readonly FileDiff[];
}

export function createAstGrepTool(presentation: ToolPresentation, io: CoreIo): ToolDefinition {
  return defineTool<typeof grepSchema, undefined>({
    ...presentationOf(presentation),
    parameters: grepSchema,
    async execute(toolCallId, params, signal) {
      const result = await io.astSearch(params, toolCallId, signal);
      return {
        content: [{ type: 'text', text: result.text }],
        details: undefined,
        ...(result.isError === true ? { isError: true } : {}),
      };
    },
  });
}

export function createAstEditTool(presentation: ToolPresentation, io: CoreIo): ToolDefinition {
  return defineTool<typeof editSchema, AstEditDetails>({
    ...presentationOf(presentation),
    parameters: editSchema,
    async execute(toolCallId, params, signal) {
      const result = await io.astEdit(params, toolCallId, signal);
      const changes = result.changes ?? [];
      return {
        content: [{ type: 'text', text: result.text }],
        details: changes.length === 0 ? {} : { fileDiffs: changes },
        ...(result.isError === true ? { isError: true } : {}),
      };
    },
  });
}
