// Shared reader for stored tool results, session history and live notifications.
import type { TodoItem, TodoStatus } from './generated/ahp.js';

const statuses = new Set<TodoStatus>([
  'pending',
  'inProgress',
  'completed',
  'blocked',
  'failed',
  'cancelled',
  'skipped',
]);

export function readTodos(value: unknown): TodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: TodoItem[] = [];
  for (const raw of value as unknown[]) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      !('content' in raw) ||
      typeof raw.content !== 'string' ||
      !('status' in raw) ||
      !statuses.has(raw.status as TodoStatus)
    )
      return undefined;
    result.push({
      content: raw.content,
      status: raw.status as TodoStatus,
      ...('id' in raw && typeof raw.id === 'string' ? { id: raw.id } : {}),
      ...('activeForm' in raw && typeof raw.activeForm === 'string'
        ? { activeForm: raw.activeForm }
        : {}),
    });
  }
  return result;
}
