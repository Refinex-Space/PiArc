// `Edit` in its three input formats (ADR-0146). Edits of one file are serialized with `Write`'s.
//
// - Replacement (`edits` of `oldText`/`newText`, the default): Pi's edit tool (matching, fuzzy
//   fallback, line-ending preservation, diff) on a stand-in path, reading and writing through
//   Core (`fs/stat`, `fs/read`, `fs/write`). T16 (architecture section 6.1.2): the read asks Core
//   to check that this session read the file and it is unchanged since (`requireFresh`), and
//   Core checks again when it writes; `replaceAll` replaces every occurrence (`replace-all.ts`);
//   without it each `oldText` must occur once, and Pi's error for several occurrences gets a
//   hint about `replaceAll`.
// - Line anchors (`edits` of `op`/`start`/`end`/`text`) and patches (`patch`): Core applies the
//   approved call itself (`fs/edit`, `piarc-edit`), under the same invariants; the tool only
//   renders the result: the change, the new anchors (line anchors), recoveries, or why nothing
//   changed with the lines to look at.
//
// Either way Core writes atomically in the file's encoding, and the diff it returns goes into
// the result's details (`fileDiff`), from where the projection puts it on the `fileChange` item.
import {
  defineTool,
  createEditToolDefinition,
  type EditOperations,
  type EditToolDetails,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { EditExcerptLine, EditRejection, FileDiff, FsEditResult } from '@piarc/protocol';
import { Type } from 'typebox';

import { asFileError, FileError, type CoreIo, type Origin } from './core-io.js';
import { lineNumberPrefix } from './line-numbers.js';
import { mutationKey, resolveToolPath } from './paths.js';
import { presentationOf, type ToolSetup } from './presentation.js';
import { replaceAll } from './replace-all.js';
import { serialized, StandIn } from './stand-in.js';

const template = createEditToolDefinition('.');

/** Pi's parameters plus `replaceAll`. */
const replaceSchema = Type.Object({
  ...template.parameters.properties,
  replaceAll: Type.Optional(
    Type.Boolean({
      description:
        'Replace every occurrence of each oldText instead of requiring exactly one. The ' +
        'match must still be exact.',
    }),
  ),
});

const OPS = ['replace', 'delete', 'insert_after', 'insert_before'] as const;

const pathParameter = Type.String({
  description: 'The file to change, absolute or relative to the working directory.',
});

/** The line-anchor format. */
const anchoredSchema = Type.Object({
  path: pathParameter,
  edits: Type.Array(
    Type.Object({
      // `{ type: "string", enum }`: some providers reject `anyOf` of constants.
      op: Type.Unsafe<(typeof OPS)[number]>({
        type: 'string',
        enum: [...OPS],
        description: 'replace, delete, insert_after or insert_before.',
      }),
      start: Type.String({
        description:
          'Anchor of the first line as Read shows it, such as "12:kq"; "0" with insert_after ' +
          'inserts at the top.',
      }),
      end: Type.Optional(
        Type.String({
          description: 'Anchor of the last line for replace and delete; start when left out.',
        }),
      ),
      text: Type.Optional(
        Type.String({
          description:
            'The new lines for replace, insert_after and insert_before, without anchors.',
        }),
      ),
    }),
    { minItems: 1 },
  ),
});

/** The patch format. */
const patchSchema = Type.Object({
  path: pathParameter,
  patch: Type.String({
    description:
      'Hunks of this file: `@@`, then unchanged lines with a leading space, removed lines ' +
      'with `-`, added lines with `+`.',
  }),
});

/** The parameter schema of each format (the edit benchmark presents the same tools). */
export const EDIT_SCHEMAS = {
  replace: replaceSchema,
  anchored: anchoredSchema,
  patch: patchSchema,
} as const;

/** Pi's details plus the change Core made. */
export type FileChangeDetails = Partial<EditToolDetails> & {
  fileDiff?: FileDiff;
  fileOperationPath?: string;
  /** Why Core left the file unchanged (line anchors, patches). */
  editRejection?: EditRejection;
};

export function createEditTool(setup: ToolSetup): ToolDefinition {
  switch (setup.editFormat ?? 'replace') {
    case 'anchored':
      return createEngineTool(setup, anchoredSchema, 'anchored');
    case 'patch':
      return createEngineTool(setup, patchSchema, 'patch');
    case 'replace':
      return createReplaceTool(setup);
  }
}

function createEngineTool(
  { io, presentation }: ToolSetup,
  schema: typeof anchoredSchema | typeof patchSchema,
  format: 'anchored' | 'patch',
): ToolDefinition {
  return defineTool<typeof schema, FileChangeDetails | undefined>({
    ...presentationOf(presentation),
    parameters: schema,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const origin: Origin = { tool: 'Edit', toolCallId };
      const target = resolveToolPath(params.path, ctx.cwd);
      return serialized(mutationKey(target), async () => {
        const result = await io.edit(target, origin);
        return {
          ...(result.applied ? {} : { isError: true }),
          content: [{ type: 'text' as const, text: engineText(result, params.path, format) }],
          details: {
            ...(result.diff == null ? {} : { fileDiff: result.diff }),
            fileOperationPath: params.path,
            ...(result.rejection == null ? {} : { editRejection: result.rejection }),
          },
        };
      });
    },
  });
}

/** What the model reads of an `fs/edit` result. */
export function engineText(
  result: FsEditResult,
  path: string,
  format: 'anchored' | 'patch',
): string {
  const parts = [result.applied ? `Edited ${path}: ${result.message}` : result.message];
  for (const warning of result.warnings ?? []) parts.push(`Note: ${warning}`);
  const excerpt = result.excerpt ?? [];
  if (excerpt.length > 0) {
    const anchored = format === 'anchored' || result.rejection === 'fileModified';
    const heading = result.applied
      ? 'The changed lines now read (with their anchors):'
      : 'Current lines of the file:';
    parts.push(`${heading}\n${excerptText(excerpt, anchored)}`);
  }
  return parts.join('\n\n');
}

/** Excerpt lines as Read shows them: anchored (`12:kq<TAB>`) or numbered. */
export function excerptText(lines: readonly EditExcerptLine[], anchored: boolean): string {
  let previous: number | undefined;
  const out: string[] = [];
  for (const line of lines) {
    if (previous !== undefined && line.line > previous + 1) out.push('…');
    const prefix = anchored ? `${String(line.line)}:${line.tag}\t` : lineNumberPrefix(line.line);
    out.push(`${prefix}${line.text}${line.cut === true ? ' […line cut here]' : ''}`);
    previous = line.line;
  }
  return out.join('\n');
}

function createReplaceTool({ io, presentation }: ToolSetup): ToolDefinition {
  return defineTool<typeof replaceSchema, FileChangeDetails | undefined>({
    ...presentationOf(presentation),
    parameters: replaceSchema,
    ...(template.constrainedSampling === undefined
      ? {}
      : { constrainedSampling: template.constrainedSampling }),
    ...(template.prepareArguments === undefined
      ? {}
      : { prepareArguments: template.prepareArguments }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const origin: Origin = { tool: 'Edit', toolCallId };
      const standIn = new StandIn(resolveToolPath(params.path, ctx.cwd));
      return serialized(mutationKey(standIn.real), async () => {
        if (params.replaceAll === true) {
          const raw = (await io.readText(standIn.real, origin, signal, true)).toString('utf8');
          const { text, count } = replaceAll(raw, params.edits, params.path);
          const fileDiff = await io.write(standIn.real, text, origin);
          return {
            content: [
              {
                type: 'text',
                text: `Replaced ${String(count)} occurrence(s) in ${params.path}.`,
              },
            ],
            details: {
              ...(fileDiff === undefined ? {} : { fileDiff }),
              fileOperationPath: params.path,
            },
          };
        }
        const change: { diff?: FileDiff } = {};
        const pi = createEditToolDefinition(ctx.cwd, {
          operations: operations(io, standIn, origin, change),
        });
        try {
          // Pi's edit takes the path and the edits; `replaceAll` is this tool's own.
          const result = await pi.execute(
            toolCallId,
            { path: standIn.path, edits: params.edits },
            signal,
            onUpdate,
            ctx,
          );
          const restored = standIn.restore(result, params.path);
          const details: FileChangeDetails = {
            ...restored.details,
            ...(change.diff === undefined ? {} : { fileDiff: change.diff }),
            fileOperationPath: params.path,
          };
          return { ...restored, details };
        } catch (error) {
          throw withReplaceAllHint(standIn.restoreError(error, params.path));
        }
      });
    },
  });
}

/** Pi's error for a text found several times, with the way out this tool adds. */
function withReplaceAllHint(error: unknown): unknown {
  if (error instanceof Error && /^Found \d+ occurrences\b/.test(error.message)) {
    const hinted = new Error(
      `${error.message} To change every occurrence, call Edit again with replaceAll: true.`,
    );
    hinted.name = error.name;
    return hinted;
  }
  return error;
}

function operations(
  io: CoreIo,
  standIn: StandIn,
  origin: Origin,
  change: { diff?: FileDiff },
): EditOperations {
  return {
    // Pi checks read and write access: a missing file is ENOENT, a read-only one EACCES.
    access: async (file) => {
      const target = standIn.resolve(file);
      let stat;
      try {
        stat = await io.stat(target, origin);
      } catch (error) {
        throw asFileError(error, 'access', target);
      }
      if (stat.readonly) {
        throw new FileError('EACCES', 'access', target);
      }
    },
    readFile: async (file) => {
      const target = standIn.resolve(file);
      try {
        return await io.readText(target, origin, undefined, true);
      } catch (error) {
        throw asFileError(error, 'read', target);
      }
    },
    writeFile: async (file, content) => {
      const target = standIn.resolve(file);
      try {
        const diff = await io.write(target, content, origin);
        if (diff !== undefined) {
          change.diff = diff;
        }
      } catch (error) {
        throw asFileError(error, 'open', target);
      }
    },
  };
}
