import { GET_GOAL, PROPOSE_GOAL, REPORT_GOAL } from './prompts/goals.js';
// Goal tools expose Core observations and proposals. User control is a separate desktop channel.
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { CoreBridge } from '../runtime/core-bridge.js';

const text = Type.String({ minLength: 1, maxLength: 4000 });
const criterion = Type.Object({
  id: text,
  text,
  method: Type.Union(['nodeTest', 'semantic', 'human'].map((v) => Type.Literal(v))),
  target: Type.Optional(text),
  platform: Type.Optional(text),
});
const contract = Type.Object({
  objective: text,
  constraints: Type.String({ maxLength: 4000 }),
  criteria: Type.Array(criterion, { minItems: 1, maxItems: 32 }),
  budget: Type.Object({
    turns: Type.Integer({ minimum: 1, maximum: 100 }),
    tokens: Type.Integer({ minimum: 1, maximum: 10000000 }),
    minutes: Type.Integer({ minimum: 1, maximum: 1440 }),
    strictTokens: Type.Optional(Type.Boolean()),
    maxCostMicros: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000000000 })),
    mediaCredits: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })),
  }),
});
export function goalTools(bridge: CoreBridge, sessionId: string) {
  const invoke = async (
    tool: string,
    toolCallId: string,
    input: object,
    signal: AbortSignal | undefined,
  ) => {
    const result = await bridge.request(
      'goal/tool',
      { tool, sessionId, toolCallId, input },
      { ...(signal ? { signal } : {}), timeoutMs: 30000 },
    );
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: {} };
  };
  return [
    defineTool({
      exposure: 'deferred',
      name: 'GoalGet',
      label: 'Current goal',
      description: GET_GOAL,
      parameters: Type.Object({}),
      execute: (id, input, signal) => invoke('GoalGet', id, input, signal),
    }),
    defineTool({
      exposure: 'deferred',
      name: 'GoalManage',
      label: 'Propose goal',
      description: PROPOSE_GOAL,
      parameters: Type.Object({
        action: Type.Union(
          ['draft', 'edit', 'pause', 'resume', 'cancel', 'clear'].map((v) => Type.Literal(v)),
        ),
        goalId: Type.Optional(text),
        revision: Type.Optional(Type.Integer({ minimum: 1 })),
        contract: Type.Optional(contract),
        patch: Type.Optional(
          Type.Object({
            objective: Type.Optional(text),
            constraints: Type.Optional(Type.String({ maxLength: 4000 })),
            addCriteria: Type.Optional(Type.Array(criterion, { maxItems: 32 })),
            budget: Type.Optional(Type.Partial(contract.properties.budget)),
          }),
        ),
      }),
      execute: (id, input, signal) => invoke('GoalManage', id, input, signal),
    }),
    defineTool({
      exposure: 'deferred',
      name: 'GoalReport',
      label: 'Report goal evidence',
      description: REPORT_GOAL,
      parameters: Type.Object({
        goalId: text,
        revision: Type.Integer({ minimum: 1 }),
        kind: Type.Union([
          Type.Literal('completion'),
          Type.Literal('blocker'),
          Type.Literal('progress'),
        ]),
        reason: text,
        evidenceIds: Type.Optional(Type.Array(text, { maxItems: 16 })),
      }),
      execute: (id, input, signal) => invoke('GoalReport', id, input, signal),
    }),
  ];
}
