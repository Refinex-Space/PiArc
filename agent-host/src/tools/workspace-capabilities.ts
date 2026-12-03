import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { presentationOf, type ToolSetup } from './presentation.js';

const parameters = Type.Object({
  capability: Type.Union([Type.Literal('git'), Type.Literal('node'), Type.Literal('java')]),
  relevance: Type.Union([
    Type.Literal('required'),
    Type.Literal('recommended'),
    Type.Literal('optional'),
  ]),
  purpose: Type.String({
    minLength: 1,
    maxLength: 160,
    description: 'Why the task needs this capability',
  }),
  cwd: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 512,
      description:
        'Directory in this session to inspect. Defaults to the current command directory.',
    }),
  ),
});

export function createWorkspaceCapabilitiesTool({ io, presentation }: ToolSetup): ToolDefinition {
  return defineTool({
    ...presentationOf(presentation),
    parameters,
    async execute(toolCallId, input, signal) {
      const facts = await io.workspaceCapabilities(input, toolCallId, signal);
      return { content: [{ type: 'text', text: JSON.stringify(facts) }], details: undefined };
    },
  });
}

export function createPreparationTool({
  io,
  presentation,
  checkoutNodePreparation,
}: ToolSetup): ToolDefinition {
  return defineTool({
    ...presentationOf(presentation),
    ...(!checkoutNodePreparation && {
      description:
        'Propose Git initialization for a task in this checkout. Wait for the developer to decide the displayed plan.',
      promptSnippet: 'PrepareWorkspace: propose Git initialization',
    }),
    parameters: Type.Object({
      action: checkoutNodePreparation
        ? Type.Union([Type.Literal('gitInit'), Type.Literal('installNode')])
        : Type.Literal('gitInit'),
      purpose: Type.String({ minLength: 1, maxLength: 160 }),
    }),
    async execute(toolCallId, input, signal) {
      const result = await io.prepareWorkspace(input, toolCallId, signal);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: undefined,
        terminate: result.status === 'pending',
      };
    },
  });
}
