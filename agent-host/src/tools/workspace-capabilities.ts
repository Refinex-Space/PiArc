import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { presentationOf, type ToolSetup } from './presentation.js';

const parameters = (projectToolchains = false) =>
  Type.Object({
    capability: Type.Union([
      Type.Literal('git'),
      Type.Literal('node'),
      Type.Literal('java'),
      ...(projectToolchains ? [Type.Literal('packageManager')] : []),
    ]),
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

export function createWorkspaceCapabilitiesTool({
  io,
  presentation,
  projectToolchains,
}: ToolSetup): ToolDefinition {
  return defineTool({
    ...presentationOf(presentation),
    ...(projectToolchains && {
      description:
        presentation.description +
        ' Query packageManager separately for npm requirements and lockfiles. A project-local npm entry needs a normal approved version check. A trusted Java wrapper may download its distribution on first use. Review its declared source and checksum. Set JAVA_HOME only for the approved project command, and run the original target. If no compatible JDK is verified, report which check is blocked and recheck after manual setup. For Python, use the project interpreter to try the import first. When the dependency is missing, offer its hash-locked local pure wheel with PrepareWorkspace.',
    }),
    ...presentation.explicitHelp,
    parameters: parameters(projectToolchains),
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
  projectToolchains,
}: ToolSetup): ToolDefinition {
  return defineTool({
    ...presentationOf(presentation),
    ...(projectToolchains && {
      description:
        'Propose a specific checkout operation after discussing the task with the developer. For missing Git, obtainGit offers a manual system handoff with a later read-only check. Use the absolute path of a verified existing installation first. gitInit creates repository metadata, installNode prepares a private runtime, and installWheel adds a hash-locked local pure Python package to the project virtual environment. Continue independent work after refusal.',
      promptSnippet: 'PrepareWorkspace: request a scoped operation or manual Git handoff',
    }),
    ...(!checkoutNodePreparation &&
      !projectToolchains && {
        description:
          'Propose Git initialization for a task in this checkout. Wait for the developer to decide the displayed plan.',
        promptSnippet: 'PrepareWorkspace: propose Git initialization',
      }),
    ...presentation.explicitHelp,
    parameters: Type.Object({
      action: projectToolchains
        ? Type.Union([
            Type.Literal('gitInit'),
            Type.Literal('installNode'),
            Type.Literal('obtainGit'),
            Type.Literal('installWheel'),
          ])
        : checkoutNodePreparation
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
