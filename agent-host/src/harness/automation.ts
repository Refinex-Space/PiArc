import { CREATE_SCHEDULE, MANAGE_SCHEDULE } from './prompts/automations.js';
// Core owns definitions and approval. The tool never edits local configuration or executes a schedule.
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { CoreBridge } from '../runtime/core-bridge.js';
import { isObject } from '../runtime/items.js';
const str = Type.String({ minLength: 1, maxLength: 1024 });
const end = Type.Object({
  maxRuns: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
  durationMinutes: Type.Optional(Type.Integer({ minimum: 1 })),
  throughDate: Type.Optional(str),
  condition: Type.Optional(str),
});
const schema = Type.Object({
  action: Type.Union(
    [
      'list',
      'get',
      'runs',
      'getRun',
      'update',
      'status',
      'pauseMany',
      'runNow',
      'cancel',
      'recentCommits',
      'backgroundStatus',
      'report',
    ].map((v) => Type.Literal(v)),
  ),
  id: Type.Optional(str),
  runId: Type.Optional(str),
  revision: Type.Optional(Type.Integer({ minimum: 1 })),
  targets: Type.Optional(
    Type.Array(Type.Object({ id: str, revision: Type.Integer({ minimum: 1 }) }), {
      minItems: 1,
      maxItems: 100,
    }),
  ),
  after: Type.Optional(str),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  inbox: Type.Optional(Type.Boolean()),
  status: Type.Optional(
    Type.Union(['active', 'paused', 'completed', 'archived'].map((v) => Type.Literal(v))),
  ),
  patch: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description: 'Only members the user requested to change. Nested objects merge.',
    }),
  ),
  report: Type.Optional(
    Type.Object({
      outcome: Type.Union(
        [
          'noChange',
          'findings',
          'needsAttention',
          'conditionMet',
          'conditionNotMet',
          'inconclusive',
          'failed',
        ].map((v) => Type.Literal(v)),
      ),
      summary: Type.String({ maxLength: 4000 }),
      evidence: Type.Array(str, { maxItems: 16 }),
    }),
  ),
});
export function automationTool(bridge: CoreBridge, sessionId: string) {
  return defineTool({
    name: 'AutomationManage',
    label: 'Automations',
    description: MANAGE_SCHEDULE,
    parameters: schema,
    async execute(toolCallId, input, signal) {
      const result = await bridge.request(
        'automation/manage',
        { sessionId, toolCallId, input },
        { ...(signal ? { signal } : {}), timeoutMs: 30000 },
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details:
          isObject(result) && typeof result.proposalId === 'string'
            ? { automationProposalId: result.proposalId }
            : {},
      };
    },
  });
}

const createSchema = Type.Object({
  resources: Type.Optional(
    Type.Object({
      skills: Type.Optional(Type.Array(str, { maxItems: 8 })),
      mcp: Type.Optional(Type.Array(Type.Object({ server: str, tool: str }), { maxItems: 8 })),
    }),
  ),
  title: Type.String({ maxLength: 80 }),
  prompt: Type.String({ maxLength: 8000 }),
  timezone: str,
  cadence: Type.Union(
    ['once', 'interval', 'daily', 'weekly', 'weekdays', 'monthly', 'custom'].map((v) =>
      Type.Literal(v),
    ),
  ),
  time: Type.Optional(Type.String({ description: 'Local clock time, HH:mm.' })),
  date: Type.Optional(
    Type.String({
      description: 'First eligible local date, YYYY-MM-DD. Required for a future one-off.',
    }),
  ),
  minutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 10080 })),
  weekdays: Type.Optional(Type.Array(str, { maxItems: 7 })),
  monthDay: Type.Optional(Type.Integer({ minimum: 1, maximum: 31 })),
  rrule: Type.Optional(str),
  scope: Type.Optional(Type.Union([Type.Literal('standalone'), Type.Literal('thread')])),
  worktree: Type.Optional(Type.Boolean()),
  end: Type.Optional(end),
  notify: Type.Optional(
    Type.Union(
      ['findings', 'failures', 'attention', 'always', 'silent'].map((v) => Type.Literal(v)),
    ),
  ),
  model: Type.Optional(Type.Object({ provider: str, id: str })),
  effort: Type.Optional(str),
  permission: Type.Optional(str),
  overlap: Type.Optional(str),
  misfire: Type.Optional(str),
  budget: Type.Optional(
    Type.Object({
      requests: Type.Integer(),
      toolCalls: Type.Integer(),
      timeoutMinutes: Type.Integer(),
      maxCostCents: Type.Optional(Type.Integer()),
      dailyRequests: Type.Optional(Type.Integer()),
      monthlyRequests: Type.Optional(Type.Integer()),
    }),
  ),
});
export function automationCreateTool(bridge: CoreBridge, sessionId: string) {
  return defineTool({
    name: 'AutomationCreate',
    label: 'Schedule a task',
    description: CREATE_SCHEDULE,
    parameters: createSchema,
    async execute(toolCallId, input, signal) {
      const result = await bridge.request(
        'automation/manage',
        { sessionId, toolCallId, tool: 'AutomationCreate', input },
        { ...(signal ? { signal } : {}), timeoutMs: 30000 },
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: isObject(result) ? { automationProposalId: result.proposalId } : {},
      };
    },
  });
}
