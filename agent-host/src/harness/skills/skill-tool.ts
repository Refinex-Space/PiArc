// The `Skill` tool (T37, ADR-0054 rule 7): loads a skill's instructions through Core
// (`skills/invoke`), which consumes the call's approval, fills in the arguments, grants the
// skill's `allowed-tools` until the turn ends and turns its hooks on. The instructions are the
// tool result, so they stay in the conversation with the call that loaded them.
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { presentationOf } from '../../tools/presentation.js';
import type { ToolPresentation } from '../../tools/profile.js';
import type { SessionSkills } from './session-skills.js';

const schema = Type.Object({
  skill: Type.String({ minLength: 1, description: 'The skill’s name as listed' }),
  args: Type.Optional(Type.String({ description: 'Text the skill works with' })),
});

/** What the transcript keeps about a load (`details.skill`). */
export interface SkillToolDetails {
  readonly skill: string;
}

export function createSkillTool(
  presentation: ToolPresentation,
  skills: SessionSkills,
): ToolDefinition {
  return defineTool<typeof schema, SkillToolDetails>({
    ...presentationOf(presentation),
    parameters: schema,
    async execute(toolCallId, params, signal) {
      const loaded = await skills.load(toolCallId, params.skill.trim(), params.args, signal);
      return {
        content: [{ type: 'text', text: loaded.text }],
        details: { skill: loaded.name },
      };
    },
  });
}

export function createPublishSkillTool(
  presentation: ToolPresentation,
  skills: SessionSkills,
): ToolDefinition {
  return defineTool({
    ...presentationOf(presentation),
    parameters: Type.Object({
      operation: Type.Union([Type.Literal('create'), Type.Literal('install')]),
      source: Type.String({
        minLength: 1,
        description: 'Complete skill directory staged inside the active workspace',
      }),
      exactDirectory: Type.Optional(
        Type.Boolean({
          description:
            'True if destination is the complete skill folder explicitly requested by the user.',
        }),
      ),
      destination: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            'Destination parent, or the exact folder with exactDirectory. Omit for the PiArc user catalog.',
        }),
      ),
    }),
    async execute(toolCallId, input, signal) {
      const result = await skills.publish(toolCallId, input, signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: undefined };
    },
  });
}
