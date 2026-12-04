// Notices the Harness Kit adds to the conversation (reminders, T26). PiArc's own text
// (ADR-0006); `scripts/dev/check-prompt-originality.mjs` checks it with the system prompt.
import type { PermissionMode, TodoItem } from '@piarc/protocol';

const MODE_NAMES: Record<PermissionMode, string> = {
  default: 'Manual: file changes and commands that are not read-only ask the user first',
  acceptEdits:
    'Accept edits: file changes inside the workspace run without asking, commands still ask',
  plan: 'Plan',
  bypassPermissions: 'Bypass permissions: tool calls run without asking',
  auto: 'Auto review: workspace edits run without asking, and a reviewer model decides most other calls in place of the user',
};

/**
 * Plan mode turned on (ADR-0103): what plan mode forbids, how to arrive at a plan, and how a plan
 * reaches the user. PiArc's own wording (ADR-0006).
 */
export const PLAN_ON = [
  'Plan mode is on. The user wants a plan before anything changes: investigate and design, ' +
    'but change nothing. The permission check refuses file writes and commands that are not ' +
    'read-only.',
  '',
  'Working toward the plan:',
  '1. Learn what the request touches: read the relevant code, look for functions and patterns ' +
    'to reuse, and find out how the result can be checked. With the Agent tool, Explore ' +
    'subagents can survey separate areas in parallel.',
  '2. When a choice depends on what the user wants and the code cannot settle it, ask with ' +
    'AskUserQuestion instead of assuming.',
  '3. Write the plan in Markdown: the goal, the one approach you recommend, the steps in order ' +
    'with the files and functions they change, and how the result will be verified. Make it ' +
    'short enough to review and exact enough to follow.',
  "4. When it is ready, submit it with ExitPlanMode and wait for the user's decision; do not " +
    'ask for approval in a message.',
  '',
  'Say in a sentence what you are looking into as you go, so the user can follow the work. ' +
    'When the user answers a submitted plan with a message, act on it and submit the revised ' +
    'plan in full.',
].join('\n');

/** Plan mode turned off; `mode` is the mode now. */
export function planOff(mode: PermissionMode): string {
  return `Plan mode is off. The permission mode is now ${MODE_NAMES[mode]}.`;
}

function label(todo: TodoItem): string {
  return todo.status === 'inProgress' ? 'in progress' : todo.status;
}

/** The task list has open tasks and went `rounds` rounds of tool calls without an update. */
export function staleListNotice(todos: readonly TodoItem[], rounds: number): string {
  const open = todos.filter((todo) => todo.status === 'pending' || todo.status === 'inProgress');
  return [
    `The task list has not changed for ${String(rounds)} rounds of tool calls and still has open tasks:`,
    ...open.map((todo) => `- [${label(todo)}] ${todo.content}`),
    'If the work has moved on, bring the list up to date with TodoWrite: mark finished tasks ' +
      'completed and add tasks that came up. If it is still accurate, continue; this note is ' +
      'not for the user.',
  ].join('\n');
}

/** The conservative profile (T29): work has gone on for a while without a task list. */
export function startListNotice(rounds: number): string {
  return (
    `${String(rounds)} rounds of tool calls have passed and there is no task list yet. If the ` +
    'work has more than one step, write the steps with TodoWrite now, one in_progress, and ' +
    'update it as each one is finished. This note is not for the user.'
  );
}

/** Context a hook added (T27); a Stop hook's reasons ask the model to go on. */
export function hookContextNotice(event: string, text: string): string {
  return event === 'Stop' || event === 'SubagentStop'
    ? `A ${event} hook asked to continue:\n${text}`
    : `Context from a ${event} hook:\n${text}`;
}

/** A hook ended the previous run before the next model request (T38: PostToolBatch). */
export function hookStoppedRun(event: string, reason: string): string {
  return `A ${event} hook ended the previous run before your next step:\n${reason}`;
}

/** A file the session read or wrote changed outside it (T27). */
export function fileChangedNotice(path: string, change: 'modified' | 'deleted'): string {
  return change === 'deleted'
    ? `${path} was deleted outside this session after you last read or wrote it.`
    : `${path} was changed outside this session after you last read or wrote it. ` +
        'Read it again before you rely on its content or edit it.';
}

/** A background task reported back (T27 entry point, T32 source). */
export function backgroundTaskNotice(source: string, text: string): string {
  return `Background task ${source}:\n${text}`;
}

/** The first section of what a compaction gives back. */
export const RESTORE_INTRO =
  'The conversation above was compacted into a summary. The state below was read again ' +
  'after the summary was written; it is current.';

/** Brief branch facts when only references fit. A past failure does not establish current status. */
export function restoredStatus(
  mode?: PermissionMode,
  failure?: { name: string; id: string },
): string {
  return [
    ...(mode === undefined ? [] : [`Current permission mode: ${mode}.`]),
    ...(failure === undefined
      ? []
      : [`Earlier tool error receipt: ${failure.name} (${failure.id}).`]),
  ].join('\n');
}

export function earlierDelivery(observation: string): string {
  return `At compaction, Core observed this dispatch in its owning session. Check the current task or destination before relying on that outcome. ${observation}`;
}

export const NO_DELIVERY_RECEIPT =
  'A previous tool reply was lost. This session cannot confirm its receipt. Verify the destination before acting.';

export const DELIVERY_REFERENCE = 'Check earlier dispatch receipts before repeating an operation.';

export function omittedDeliveries(count: number): string {
  return `${String(count)} older dispatches with missing replies remain in the branch history. Check their destinations before repeating them.`;
}

export function planReference(id: string): string {
  return `Approved plan entry: ${id}`;
}

/** The approved plan, given back after a compaction. */
export function restoredPlan(plan: string, mode: PermissionMode): string {
  return `The plan the user approved (the permission mode then became ${MODE_NAMES[mode]}):\n${plan}`;
}

/** The task list, given back after a compaction. */
export function restoredTodos(todos: readonly TodoItem[]): string {
  return [
    'The task list as it stands:',
    ...todos.map((t) => `- [${label(t)}] ${t.content}${t.id ? ` (id: ${t.id})` : ''}`),
  ].join('\n');
}

/** A skill's instructions, given back after a compaction. */
export function restoredSkill(name: string, body: string): string {
  return `Instructions of the skill "${name}", invoked earlier in this session:\n${body}`;
}

/** A recently used file, given back after a compaction. */
export function restoredFile(path: string, content: string): string {
  return `Current content of ${path}, a file used recently in this session:\n${content}`;
}

/** Recently used files left out to keep within the limits. */
export function omittedFiles(paths: readonly string[]): string {
  return [
    'Also used recently, left out to save context (read them again if you need them):',
    ...paths.map((path) => `- ${path}`),
  ].join('\n');
}

/** What a text cut to its limit says about the rest. */
export function cutNote(tokens: number): string {
  return `[about ${String(tokens)} more tokens left out]`;
}

/** Core sends only the scoped preparation facts. Its decision stays in the desktop. */
export function preparationNotice(facts: string, reconsider: boolean): string {
  const next = reconsider
    ? 'The developer requested a new plan. Use PrepareWorkspace to offer the currently available operation for a separate decision.'
    : 'Continue the original task with these observations. Leave a declined or uncertain operation alone.';
  return facts + '\n' + next;
}
