// Renders a saved checklist. Durations and tool activity never advance a step.
import type { TodoItem, PlanRecord } from '@piarc/protocol';
import { useState, useSyncExternalStore } from 'react';
import { useT } from '../app/app-context.js';
import {
  BlockedGlyph,
  DoneGlyph,
  MinusIcon,
  ChevronDownIcon,
  PauseGlyph,
  StopGlyph,
  WarningGlyph,
  SpinnerGlyph,
} from '../shell/icons.js';
import type { SessionTranscript } from '../store/transcript.js';
import { useHarness } from '../store/hooks.js';

/** Only the exact approved branch entry may lend its title to an execution list. */
export function checklistTitle(plan: PlanRecord | undefined, entryId: unknown): string | undefined {
  if (!plan || plan.entryId !== entryId) return undefined;
  return /^#\s+([^\r\n]+)/u.exec(plan.plan)?.[1]?.trim();
}

export function taskKeys(todos: readonly TodoItem[]): string[] {
  const occurrences = new Map<string, number>();
  return todos.map((todo) => {
    if (todo.id) return 'id:' + todo.id;
    const rank = occurrences.get(todo.content) ?? 0;
    occurrences.set(todo.content, rank + 1);
    return JSON.stringify([todo.content, rank]);
  });
}

const marks = {
  pending: BlockedGlyph,
  inProgress: SpinnerGlyph,
  completed: DoneGlyph,
  blocked: PauseGlyph,
  failed: WarningGlyph,
  cancelled: StopGlyph,
  skipped: MinusIcon,
};

export function TaskList({
  todos,
  counted = true,
  live = false,
}: {
  readonly todos: readonly TodoItem[];
  readonly counted?: boolean;
  readonly live?: boolean;
}) {
  const t = useT();
  const done = todos.filter((todo) => todo.status === 'completed').length;
  const keys = taskKeys(todos);
  return (
    <div className="task-list">
      {counted && (
        <span className="task-count" data-testid="task-count">
          {t('tasks.count', { done, total: todos.length })}
        </span>
      )}
      <ol>
        {todos.map((todo, index) => {
          const Mark = marks[todo.status];
          const exception = !['inProgress', 'pending', 'completed'].includes(todo.status);
          return (
            <li
              key={keys[index]}
              className={`task task-${todo.status}`}
              data-status={todo.status}
              data-live={live}
              data-testid="task"
            >
              <span className="task-mark" role="img" aria-label={t(`tasks.status.${todo.status}`)}>
                <Mark />
              </span>
              <span className="task-text">
                {todo.status === 'inProgress' ? (todo.activeForm ?? todo.content) : todo.content}
                {exception && <small>{t(`tasks.status.${todo.status}`)}</small>}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function Checklist({
  todos,
  title,
  compact = false,
  live = false,
}: {
  readonly todos: readonly TodoItem[];
  readonly title: string;
  readonly compact?: boolean;
  readonly live?: boolean;
}) {
  const t = useT();
  const [choice, setChoice] = useState<boolean>();
  const open = choice ?? (!compact && todos.length <= 7);
  const done = todos.filter((todo) => todo.status === 'completed').length;
  const active = todos.find((todo) => todo.status === 'inProgress');
  const label = live && !open && active ? (active.activeForm ?? active.content) : title;
  if (!todos.length) return <span className="muted">{t('tasks.empty')}</span>;
  return (
    <div className={`checklist${compact ? ' is-compact' : ''}`}>
      <button
        type="button"
        className="checklist-heading"
        aria-expanded={open}
        onClick={() => {
          setChoice(!open);
        }}
      >
        <strong>{label}</strong>
        <span className="task-count" data-testid="task-count">
          {t('tasks.count', { done, total: todos.length })}
        </span>
        <ChevronDownIcon />
      </button>
      {open && (
        <div className="checklist-body">
          <progress aria-label={t('tasks.title')} max={todos.length} value={done} />
          <TaskList todos={todos} counted={false} live={live} />
          {!live && active && <p className="checklist-last">{t('tasks.lastReport')}</p>}
        </div>
      )}
    </div>
  );
}

export function ActiveChecklist({
  sessionId,
  transcript,
  turnId,
}: {
  readonly sessionId: string;
  readonly transcript: SessionTranscript;
  readonly turnId: string | undefined;
}) {
  const t = useT();
  const harness = useHarness(sessionId);
  const writes = useSyncExternalStore(transcript.subscribeTaskWrites, transcript.taskWrites);
  const latest = transcript.row(writes.at(-1) ?? '');
  if (
    !turnId ||
    (harness?.todoTurnId ?? (latest?.kind === 'item' ? latest.turnId : undefined)) !== turnId ||
    !harness?.todos.length
  )
    return null;
  const title = checklistTitle(harness.plan, harness.todoPlanEntryId);
  return (
    <section className="active-checklist" data-testid="active-checklist">
      <Checklist live compact title={title ?? t('tasks.title')} todos={harness.todos} />
    </section>
  );
}
