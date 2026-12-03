// The task list (architecture section 6.5, T26). `TodoWrite` takes Claude Code's parameters
// (`todos` of `content`, `status` pending | in_progress | completed, `activeForm`) and replaces
// the whole list. The list is stored in the result's `details` (protocol shape, camelCase
// status), so a branch's list is its last successful `TodoWrite` result and follows the branch
// on fork and rewind, as in Pi's `todo.ts` example.
//
// - `harness/todo` reports each new list right after the call's `item/completed`.
// - A list with open tasks that `TODO_REMINDER_ROUNDS` rounds of tool calls left unchanged gets
//   a reminder (key `todo`); the count starts again after the reminder.
//
// `currentTodos` is the injection interface T27 uses to give the list back after compaction.
import {
  defineTool,
  type ExtensionFactory,
  type SessionEntry,
  type SessionManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { readTodos, type TodoItem, type TodoStatus, type HarnessState } from '@piarc/protocol';
import { Type } from 'typebox';

import { isObject } from '../runtime/items.js';
import { presentationOf } from '../tools/presentation.js';
import type { ToolPresentation } from '../tools/profile.js';
import { startListNotice, staleListNotice } from './prompts/notices.js';
import { REMINDER_ENTRY, reminderKeys, type Reminders } from './reminders.js';

export { staleListNotice };

/** Rounds of tool calls (model replies that call tools) without a list update before the
 * model is reminded of an open task list. */
export const TODO_REMINDER_ROUNDS = 8;

/** Reminder key of the stale-list notice. */
export const TODO_REMINDER = 'todo';

const STATUS = {
  pending: 'pending',
  in_progress: 'inProgress',
  completed: 'completed',
  blocked: 'blocked',
  failed: 'failed',
  cancelled: 'cancelled',
  skipped: 'skipped',
} as const satisfies Record<string, TodoStatus>;

const todoSchema = Type.Object({
  planEntryId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'For work on an approved plan, its entry ID from ExitPlanMode. Omit for independent work.',
    }),
  ),
  todos: Type.Array(
    Type.Object({
      id: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 128,
          description: 'Unique task key. Keep it when renaming, retrying, or moving this step.',
        }),
      ),
      content: Type.String({
        minLength: 1,
        description: 'The task, in the imperative ("Run the tests").',
      }),
      status: Type.Union(
        [
          Type.Literal('pending'),
          Type.Literal('in_progress'),
          Type.Literal('completed'),
          Type.Literal('blocked'),
          Type.Literal('failed'),
          Type.Literal('cancelled'),
          Type.Literal('skipped'),
        ],
        { description: 'Report the actual state. Use in_progress for the current phase.' },
      ),
      activeForm: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'The task as it reads while in progress ("Running the tests").',
        }),
      ),
    }),
    { description: 'The whole list, in order; it replaces the previous one.' },
  ),
});

export function todosOf(details: unknown): TodoItem[] | undefined {
  return isObject(details) ? readTodos(details.todos) : undefined;
}

function isTodoResult(entry: SessionEntry, canonical: (tool: string) => string): boolean {
  return (
    entry.type === 'message' &&
    entry.message.role === 'toolResult' &&
    !entry.message.isError &&
    canonical(entry.message.toolName) === 'TodoWrite' &&
    todosOf(entry.message.details) !== undefined
  );
}

/** The task list of the branch: its last successful `TodoWrite` result, or an empty list. */
export function currentTodos(
  entries: readonly SessionEntry[],
  canonical: (tool: string) => string,
): TodoItem[] {
  return currentChecklist(entries, canonical)?.todos ?? [];
}

export function checklistOf(
  details: unknown,
): Pick<HarnessState, 'todos' | 'todoTurnId' | 'todoPlanEntryId'> | undefined {
  const todos = todosOf(details);
  if (!todos || !isObject(details)) return undefined;
  return {
    todos,
    ...(typeof details.todoTurnId === 'string' ? { todoTurnId: details.todoTurnId } : {}),
    ...(typeof details.todoPlanEntryId === 'string'
      ? { todoPlanEntryId: details.todoPlanEntryId }
      : {}),
  };
}

export function currentChecklist(
  entries: readonly SessionEntry[],
  canonical: (tool: string) => string,
) {
  const entry = entries.findLast((e) => isTodoResult(e, canonical));
  return entry?.type === 'message' && entry.message.role === 'toolResult'
    ? checklistOf(entry.message.details)
    : undefined;
}

/** Rounds of tool calls since the last list update or stale-list reminder on the branch. */
export function roundsSinceUpdate(
  entries: readonly SessionEntry[],
  canonical: (tool: string) => string,
): number {
  let rounds = 0;
  for (const entry of entries.toReversed()) {
    if (isTodoResult(entry, canonical)) break;
    if (
      entry.type === 'custom_message' &&
      entry.customType === REMINDER_ENTRY &&
      reminderKeys(entry.details).includes(TODO_REMINDER)
    ) {
      break;
    }
    if (
      entry.type === 'message' &&
      entry.message.role === 'assistant' &&
      entry.message.content.some((part) => part.type === 'toolCall')
    ) {
      rounds++;
    }
  }
  return rounds;
}

function summary(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return 'The task list is now empty.';
  const count = (status: TodoStatus): number => todos.filter((t) => t.status === status).length;
  const active = todos.find((todo) => todo.status === 'inProgress');
  return (
    `Task list saved: ${String(todos.length)} tasks, ${String(count('completed'))} completed, ` +
    `${String(count('inProgress'))} in progress, ${String(count('pending'))} pending.` +
    (['blocked', 'failed', 'cancelled', 'skipped'] as const)
      .filter((state) => count(state) > 0)
      .map((state) => ` ${String(count(state))} ${state}.`)
      .join('') +
    (active === undefined ? '' : ` Current task: ${active.activeForm ?? active.content}.`)
  );
}

export function createTodoWriteTool(
  presentation: ToolPresentation,
  approvedPlan: () => string | undefined = () => undefined,
  activeTurn: () => string | undefined = () => undefined,
  previousList: () => ReturnType<typeof currentChecklist> = () => undefined,
): ToolDefinition {
  return defineTool<typeof todoSchema, { todos: TodoItem[] }>({
    ...presentationOf(presentation),
    parameters: todoSchema,
    async execute(_toolCallId, params) {
      if (params.planEntryId !== undefined && params.planEntryId !== approvedPlan()) {
        throw new Error('This plan is not the current approved revision on this branch.');
      }
      const ids = params.todos.flatMap((t) => (t.id === undefined ? [] : [t.id]));
      if (new Set(ids).size !== ids.length || params.todos.some((t) => !t.content.trim())) {
        throw new Error('Use distinct task IDs and a non-empty description for each task.');
      }
      const todos: TodoItem[] = params.todos.map((todo) => ({
        ...(todo.id === undefined ? {} : { id: todo.id }),
        content: todo.content,
        status: STATUS[todo.status],
        ...(todo.activeForm === undefined ? {} : { activeForm: todo.activeForm }),
      }));
      // A shorter replacement may be legitimate. Claiming all done must account for the
      // previous open phases, including a duplicate legacy label, on this same checklist.
      if (todos.length && todos.every((todo) => todo.status === 'completed')) {
        const previous = previousList();
        if (previous && (previous.todoPlanEntryId ?? undefined) === params.planEntryId) {
          const key = (t: TodoItem) => (t.id ? 'id:' + t.id : 'text:' + t.content);
          const remaining = new Map<string, number>();
          for (const task of todos) remaining.set(key(task), (remaining.get(key(task)) ?? 0) + 1);
          for (const task of previous.todos ?? []) {
            if (
              task.status === 'completed' ||
              task.status === 'skipped' ||
              task.status === 'cancelled'
            )
              continue;
            const left = remaining.get(key(task)) ?? 0;
            if (!left)
              throw new Error(
                'An unfinished step was removed. Record its outcome before reporting the whole list complete.',
              );
            remaining.set(key(task), left - 1);
          }
        }
      }
      const turn = activeTurn();
      return Promise.resolve({
        content: [{ type: 'text', text: summary(todos) }],
        details: {
          todos,
          ...(turn ? { todoTurnId: turn } : {}),
          ...(params.planEntryId ? { todoPlanEntryId: params.planEntryId } : {}),
        },
      });
    },
  });
}

/** Rounds of tool calls without a list after which the conservative profile (T29) asks the
 * model to start one, and its stale-list threshold. */
export const CONSERVATIVE_TODO_ROUNDS = 3;

/** Watches one session's list: queues the stale-list reminder after a round of tool calls.
 * `conservative()` (the conservative Tool Profile, T29) reminds sooner and also when work goes on
 * without a list. */
export function todoWatch(
  manager: SessionManager,
  reminders: Reminders,
  canonical: (tool: string) => string,
  conservative: () => boolean = () => false,
): ExtensionFactory {
  return (pi) => {
    pi.on('turn_end', (event) => {
      if (event.toolResults.length === 0 || reminders.has(TODO_REMINDER)) return;
      if (!pi.getActiveTools().some((name) => canonical(name) === 'TodoWrite')) return;
      const branch = manager.getBranch();
      const todos = currentTodos(branch, canonical);
      const threshold = conservative() ? CONSERVATIVE_TODO_ROUNDS : TODO_REMINDER_ROUNDS;
      const rounds = roundsSinceUpdate(branch, canonical);
      if (rounds < threshold) return;
      if (todos.some((todo) => todo.status === 'pending' || todo.status === 'inProgress')) {
        reminders.enqueue(TODO_REMINDER, {
          type: 'todoStale',
          source: 'TodoWrite',
          text: staleListNotice(todos, rounds),
        });
      } else if (todos.length === 0 && conservative()) {
        reminders.enqueue(TODO_REMINDER, {
          type: 'todoStale',
          source: 'TodoWrite',
          text: startListNotice(rounds),
        });
      }
    });
  };
}
