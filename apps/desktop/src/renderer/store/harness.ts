// A session's plan and task list (T26, architecture section 6.5): the branch's state as the
// history window reports it (`harness`), then each `harness/todo` and `harness/plan`
// notification. The rail's task card, the plan panel and the panel availability read it.
import { isPermissionMode, type PlanRecord, type TodoItem, readTodos } from '@piarc/protocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const todosOf = readTodos;

/** An approved plan, or undefined when `value` is not one. */
export function planOf(value: unknown): PlanRecord | undefined {
  if (
    !isRecord(value) ||
    typeof value.plan !== 'string' ||
    typeof value.toolCallId !== 'string' ||
    typeof value.entryId !== 'string' ||
    !isPermissionMode(value.mode) ||
    // An approved plan continues in Manual or Accept edits only (Core checks the same).
    (value.mode !== 'default' && value.mode !== 'acceptEdits')
  ) {
    return undefined;
  }
  return {
    plan: value.plan,
    toolCallId: value.toolCallId,
    entryId: value.entryId,
    mode: value.mode,
  };
}

export interface HarnessSnapshot {
  readonly todos: readonly TodoItem[];
  readonly todoTurnId?: string | undefined;
  readonly todoPlanEntryId?: string | undefined;
  readonly plan: PlanRecord | undefined;
}

const EMPTY: HarnessSnapshot = { todos: [], plan: undefined };

export class SessionHarness {
  private snapshot: HarnessSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();

  state(): HarnessSnapshot {
    return this.snapshot;
  }

  /** The state of a freshly loaded history window (`harness`, absent when it has neither). */
  load(value: unknown, baseline: HarnessSnapshot = this.snapshot): void {
    const harness = isRecord(value) ? value : {};
    const listChanged = baseline.todos !== this.snapshot.todos;
    this.set({
      todoTurnId: listChanged
        ? this.snapshot.todoTurnId
        : typeof harness.todoTurnId === 'string'
          ? harness.todoTurnId
          : undefined,
      todoPlanEntryId: listChanged
        ? this.snapshot.todoPlanEntryId
        : typeof harness.todoPlanEntryId === 'string'
          ? harness.todoPlanEntryId
          : undefined,
      todos:
        baseline.todos === this.snapshot.todos
          ? (todosOf(harness.todos) ?? [])
          : this.snapshot.todos,
      plan: baseline.plan === this.snapshot.plan ? planOf(harness.plan) : this.snapshot.plan,
    });
  }

  /** Applies a session notification; false when it is not one of the harness's. */
  apply(method: string, params: Record<string, unknown>): boolean {
    if (method === 'harness/todo') {
      const todos = todosOf(params.todos);
      if (todos !== undefined)
        this.set({
          ...this.snapshot,
          todos,
          todoTurnId: typeof params.todoTurnId === 'string' ? params.todoTurnId : undefined,
          todoPlanEntryId:
            typeof params.todoPlanEntryId === 'string' ? params.todoPlanEntryId : undefined,
        });
      return true;
    }
    if (method === 'harness/plan') {
      const plan = planOf(params);
      if (plan !== undefined) this.set({ ...this.snapshot, plan });
      return true;
    }
    return false;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private set(next: HarnessSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }
}
