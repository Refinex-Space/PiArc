// The rail's task card (T26): the selected session's current task list, from its harness state
// (the last TodoWrite of the branch, live and after reloads).
import { useT } from '../app/app-context.js';
import { useHarness, useTurnInfo } from '../store/hooks.js';
import { TaskList } from './TaskProgress.js';

export function TaskPanel({ sessionId }: { readonly sessionId: string | undefined }) {
  const t = useT();
  return (
    <div className="task-panel" data-testid="task-panel">
      {sessionId ? (
        <SessionTasks sessionId={sessionId} />
      ) : (
        <p className="muted">{t('tasks.empty')}</p>
      )}
    </div>
  );
}
function SessionTasks({ sessionId }: { readonly sessionId: string }) {
  const t = useT();
  const harness = useHarness(sessionId);
  const turn = useTurnInfo(sessionId);
  if (!harness?.todos.length) return <p className="muted">{t('tasks.empty')}</p>;
  const live = turn.running && turn.turnId !== undefined && harness.todoTurnId === turn.turnId;
  return (
    <>
      <TaskList todos={harness.todos} live={live} />
      {!live && harness.todos.some((step) => step.status === 'inProgress') && (
        <p className="checklist-last">{t('tasks.lastReport')}</p>
      )}
    </>
  );
}
