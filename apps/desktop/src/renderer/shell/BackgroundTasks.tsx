// Background tasks in the window (T32, architecture section 8.2): the rail card lists the
// selected session's tasks (kind, status, how long, the last lines, a stop button); the dock
// panel lists the tasks of the workspace's sessions and shows a task's output, read from Core
// in parts (`readTaskOutput`) so the window never holds a whole log. Stopping goes through
// `stopTask`, the same Core entry as KillShell.
import type { BackgroundTask } from '@piarc/protocol';
import {
  createContext,
  useContext,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type { MessageId } from '../../shared/i18n/index.js';
import { documentWindow, useSurfaceDocument } from '../app/surface-document.js';
import { useT } from '../app/app-context.js';
import { useSession, useSessions, useTasks } from '../store/hooks.js';
import {
  durationParts,
  isBackgroundRun,
  runStatus,
  taskDuration,
  tasksOfSession,
} from '../store/tasks.js';
import { showTerminal } from '../terminal/panel-state.js';
import {
  AlertIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  DoneGlyph,
  PendingGlyph,
  StopDictationIcon,
  StopGlyph,
  LayersIcon,
  TerminalIcon,
  WarningGlyph,
} from './icons.js';
import { revealBidi } from '../transcript/reveal.js';
import { SCROLL_FOLLOW } from '../transcript/constants.js';
import { PanelEmpty } from './PanelEmpty.js';
import { IconButton } from '../app/IconButton.js';
import { Button } from '../app/Button.js';
import { showPanel } from './registry.js';
import { failureKind, reason as failureText } from './errors.js';

/** Bytes one read asks for (Core's chunk size). */
const CHUNK = 64 * 1024;

/** The output a viewer keeps, at most; older text is dropped from the start. */
const KEPT_CHARS = 512 * 1024;

/** Last lines the card shows of a running task. */
const CARD_LINES = 3;

const STATUS_MESSAGE: Record<ReturnType<typeof runStatus>, MessageId> = {
  running: 'bgTasks.status.running',
  completed: 'bgTasks.status.completed',
  failed: 'bgTasks.status.failed',
  killed: 'bgTasks.status.killed',
  interrupted: 'bgTasks.status.interrupted',
  finished: 'bgTasks.status.finished',
};

const KIND_MESSAGE: Record<BackgroundTask['kind'], MessageId> = {
  command: 'bgTasks.kind.command',
  subagent: 'bgTasks.kind.subagent',
  monitor: 'bgTasks.kind.monitor',
  terminal: 'bgTasks.kind.terminal',
  devServer: 'bgTasks.kind.devServer',
};

const TaskTime = createContext(0);

/** One timer per visible task surface. Only unfinished duration labels subscribe to it. */
function TaskTimes({
  active,
  children,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const doc = useSurfaceDocument();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const view = documentWindow(doc);
    let timer: number | undefined;
    const tick = () => {
      setNow(Date.now());
    };
    const sync = () => {
      view.clearInterval(timer);
      if (doc.visibilityState === 'visible') {
        tick();
        timer = view.setInterval(tick, 1000);
      }
    };
    sync();
    doc.addEventListener('visibilitychange', sync);
    return () => {
      view.clearInterval(timer);
      doc.removeEventListener('visibilitychange', sync);
    };
  }, [doc, active]);
  return <TaskTime.Provider value={now}>{children}</TaskTime.Provider>;
}

function LiveDuration({ task }: { readonly task: BackgroundTask }) {
  const t = useT();
  return t('bgTasks.duration', durationParts(taskDuration(task, useContext(TaskTime))));
}

function StopButton({ task }: { readonly task: BackgroundTask }) {
  const t = useT();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string>();
  if (task.status !== 'running') return null;
  const stop = () => {
    setStopping(true);
    setError(undefined);
    window.piarc
      .stopTask(task.taskId)
      .catch((reason: unknown) => {
        setError(failureText(reason));
      })
      .finally(() => {
        setStopping(false);
      });
  };
  return (
    <>
      <IconButton
        label={t(
          stopping
            ? 'bgTasks.stopping'
            : task.terminal?.commandEnd
              ? 'bgTasks.closeTerminal'
              : 'bgTasks.stop',
        )}
        size="xs"
        className="bg-task-stop"
        disabled={stopping}
        onClick={stop}
        data-testid="bg-task-stop"
      >
        <StopDictationIcon size={12} />
      </IconButton>
      {error === undefined ? null : (
        <p className="bg-task-error" role="alert">
          {t('bgTasks.stopFailed', { reason: error })}
        </p>
      )}
    </>
  );
}

/** A running terminal task opens in the terminal panel (T34). */
function OpenTerminalButton({ task }: { readonly task: BackgroundTask }) {
  const t = useT();
  if (task.kind !== 'terminal' || task.status !== 'running' || task.terminal?.terminalId == null) {
    return null;
  }
  return (
    <IconButton
      size="xs"
      label={t('bgTasks.openTerminal')}
      className="bg-task-terminal"
      data-testid="bg-task-open-terminal"
      onClick={() => {
        showTerminal(task.ownerSessionId, task.taskId);
        showPanel('terminal');
      }}
    >
      <TerminalIcon />
    </IconButton>
  );
}

const END_MARK = {
  completed: DoneGlyph,
  failed: AlertIcon,
  killed: StopGlyph,
  finished: PendingGlyph,
  interrupted: WarningGlyph,
};

function TaskRow({
  task,
  output,
}: {
  readonly task: BackgroundTask;
  readonly output?: { readonly expanded: boolean; readonly toggle: () => void };
}) {
  const t = useT();
  const status = runStatus(task);
  const running = status === 'running';
  const Mark = running ? undefined : END_MARK[status];
  const end = task.terminal?.commandEnd;
  const endedAt = end?.at ?? task.endedAt;
  const exitCode = end ? end.exitCode : task.exitCode;
  const title = revealBidi(task.title);
  return (
    <li
      className="bg-task"
      data-status={status}
      data-testid={output ? 'bg-panel-task' : 'bg-task'}
      data-task={task.taskId}
    >
      <span key={status} className="bg-task-mark" aria-hidden="true">
        {Mark && <Mark />}
      </span>
      <span className="bg-task-title" title={revealBidi(task.command ?? task.title)}>
        {title}
      </span>
      <span className="bg-task-duration">
        {endedAt == null ? (
          <LiveDuration task={task} />
        ) : (
          t('bgTasks.duration', durationParts(Math.max(0, endedAt - task.startedAt)))
        )}
      </span>
      <div className="bg-task-detail">
        <div className="bg-task-meta">
          <span>{t(KIND_MESSAGE[task.kind])}</span>
          <span>{t(STATUS_MESSAGE[status])}</span>
          {!running && exitCode != null && (
            <span>{t('bgTasks.exitCode', { code: String(exitCode) })}</span>
          )}
        </div>
        {(output !== undefined || task.status === 'running') && (
          <div className="bg-task-actions">
            <OpenTerminalButton task={task} />
            <StopButton task={task} />
            {output && (
              <Button
                size="small"
                variant="ghost"
                className="bg-task-disclosure"
                aria-label={t(output.expanded ? 'bgTasks.hideOutput' : 'bgTasks.showOutput')}
                aria-expanded={output.expanded}
                onClick={output.toggle}
              >
                {t('bgTasks.showOutput')}
                <ChevronDownIcon size={12} />
              </Button>
            )}
          </div>
        )}
      </div>
      {output?.expanded && <TaskOutput task={task} />}
      {!output && task.status === 'running' && task.tail && task.tail.length > 0 && (
        <pre className="bg-task-tail">{task.tail.slice(-CARD_LINES).join('\n')}</pre>
      )}
    </li>
  );
}

function TaskCount({ running, total }: { readonly running: number; readonly total: number }) {
  const t = useT();
  return (
    <span className="bg-task-count">
      {t(running > 0 ? 'bgTasks.runningCount' : 'bgTasks.finishedGroup', {
        count: running || total,
      })}
    </span>
  );
}

/** The count remains visible when the session card is collapsed. */
export function TasksCardCount({ sessionId }: { readonly sessionId: string | undefined }) {
  const all = useTasks();
  const tasks = useMemo(() => tasksOfSession(all, sessionId), [all, sessionId]);
  return (
    <TaskCount
      running={tasks.filter((task) => runStatus(task) === 'running').length}
      total={tasks.length}
    />
  );
}

/** The rail card: the selected session's background tasks. */
export function TasksCard({ sessionId }: { readonly sessionId: string }) {
  const t = useT();
  const all = useTasks();
  const tasks = useMemo(() => tasksOfSession(all, sessionId), [all, sessionId]);
  const running = tasks.filter((task) => runStatus(task) === 'running');
  const recent = tasks.reduce<BackgroundTask | undefined>((latest, task) => {
    const ended = task.terminal?.commandEnd?.at ?? task.endedAt ?? 0;
    return !latest || ended > (latest.terminal?.commandEnd?.at ?? latest.endedAt ?? 0)
      ? task
      : latest;
  }, undefined);
  const visible = running.length ? running : recent ? [recent] : [];
  return (
    <TaskTimes active={running.length > 0}>
      <div className="bg-tasks-card" data-testid="bg-tasks-card">
        {tasks.length === 0 ? (
          <p className="muted">{t('bgTasks.empty')}</p>
        ) : (
          <ul className="bg-task-list">
            {visible.map((task) => (
              <TaskRow key={task.taskId} task={task} />
            ))}
          </ul>
        )}
        <Button
          size="small"
          variant="ghost"
          className="bg-card-all"
          onClick={() => {
            showPanel('background-tasks');
          }}
        >
          {t('bgTasks.openPanel')}
          <ArrowRightIcon size={12} />
        </Button>
      </div>
    </TaskTimes>
  );
}

interface Loaded {
  /** Byte offset of the first byte read. */
  readonly start: number;
  /** Where the next read starts. */
  readonly end: number;
  readonly text: string;
}

/** What a viewer uses of a `TaskOutputChunk`. */
interface Chunk {
  readonly text: string;
  readonly nextOffset: number;
}

function chunkOf(json: string): Chunk {
  const value: unknown = JSON.parse(json);
  if (
    typeof value !== 'object' ||
    value === null ||
    !('text' in value) ||
    !('nextOffset' in value) ||
    typeof value.text !== 'string' ||
    typeof value.nextOffset !== 'number'
  ) {
    throw new Error('malformed output chunk');
  }
  return { text: value.text, nextOffset: value.nextOffset };
}

/** A task's output: its end first, more as it grows, earlier parts on request. */
function TaskOutput({ task }: { readonly task: BackgroundTask }) {
  const t = useT();
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState<string>();
  const reading = useRef(false);
  const bytes = task.outputBytes;
  const log = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (log.current && following.current) log.current.scrollTop = log.current.scrollHeight;
  }, [loaded]);
  useEffect(() => {
    if (task.outputPath == null || reading.current) return;
    const read = (offset: number, apply: (chunk: Chunk) => void) => {
      reading.current = true;
      window.piarc
        .readTaskOutput(task.taskId, offset, CHUNK)
        .then((json) => {
          apply(chunkOf(json));
          setError(undefined);
        })
        .catch((reason: unknown) => {
          setError(
            failureKind(reason) === 'notFound'
              ? t('bgTasks.outputUnavailable')
              : t('bgTasks.readFailed', { reason: failureText(reason) }),
          );
        })
        .finally(() => {
          reading.current = false;
        });
    };
    if (loaded === undefined) {
      const start = Math.max(0, bytes - CHUNK);
      read(start, (chunk) => {
        setLoaded({ start, end: chunk.nextOffset, text: chunk.text });
      });
    } else if (bytes > loaded.end) {
      read(loaded.end, (chunk) => {
        setLoaded((old) =>
          old === undefined
            ? old
            : { ...old, end: chunk.nextOffset, text: (old.text + chunk.text).slice(-KEPT_CHARS) },
        );
      });
    }
  }, [task.taskId, task.outputPath, bytes, loaded, t]);
  if (task.outputPath == null) {
    return <p className="muted small">{t('bgTasks.noOutputFile')}</p>;
  }
  const earlier = () => {
    if (loaded === undefined || loaded.start === 0) return;
    following.current = false;
    const start = Math.max(0, loaded.start - CHUNK);
    window.piarc
      .readTaskOutput(task.taskId, start, loaded.start - start)
      .then((json) => {
        const chunk = chunkOf(json);
        setLoaded((old) =>
          old === undefined
            ? old
            : { ...old, start, text: (chunk.text + old.text).slice(0, KEPT_CHARS) },
        );
      })
      .catch((reason: unknown) => {
        setError(
          failureKind(reason) === 'notFound'
            ? t('bgTasks.outputUnavailable')
            : t('bgTasks.readFailed', { reason: failureText(reason) }),
        );
      });
  };
  return (
    <div className="bg-task-output" data-testid="bg-task-output">
      {loaded !== undefined && loaded.start > 0 ? (
        <button type="button" className="button" onClick={earlier}>
          {t('bgTasks.loadMore')}
        </button>
      ) : null}
      {error === undefined ? null : (
        <p className="bg-task-error" role="alert">
          {error}
        </p>
      )}
      {loaded === undefined ? (
        error === undefined ? (
          <p className="muted small" role="status">
            {t('agents.loading')}
          </p>
        ) : null
      ) : loaded.text.length === 0 ? (
        <p className="muted small">{t('bgTasks.noOutput')}</p>
      ) : (
        <pre
          className="bg-task-log"
          ref={log}
          onScroll={(event) => {
            const element = event.currentTarget;
            following.current =
              element.scrollHeight - element.clientHeight - element.scrollTop <=
              SCROLL_FOLLOW.resumePx;
          }}
        >
          {loaded.text}
        </pre>
      )}
      <p className="bg-task-output-meta muted small">
        {t('bgTasks.outputSize', { bytes: String(bytes) })}
        <span title={revealBidi(task.outputPath)}>{revealBidi(task.outputPath)}</span>
      </p>
    </div>
  );
}

/** The dock panel: the background tasks of the selected session's workspace, by session. */
export function TasksPanel({ sessionId }: { readonly sessionId: string | undefined }) {
  const t = useT();
  const all = useTasks();
  const sessions = useSessions();
  const workspace = useSession(sessionId)?.workspace;
  const [open, setOpen] = useState<string>();
  const [showFinished, setShowFinished] = useState<boolean>();
  const groups = useMemo(() => {
    const ofWorkspace = all.filter((task) => task.workspace === workspace && isBackgroundRun(task));
    const order: string[] = [];
    const bySession = new Map<string, BackgroundTask[]>();
    for (const task of ofWorkspace) {
      const list = bySession.get(task.ownerSessionId);
      if (list === undefined) {
        order.push(task.ownerSessionId);
        bySession.set(task.ownerSessionId, [task]);
      } else {
        list.push(task);
      }
    }
    // The selected session first.
    order.sort((a, b) => Number(b === sessionId) - Number(a === sessionId));
    return order.map((id) => ({ id, tasks: bySession.get(id) ?? [] }));
  }, [all, workspace, sessionId]);
  const finished = groups
    .flatMap((group) => group.tasks)
    .filter((task) => runStatus(task) !== 'running');
  const expanded = showFinished ?? finished.some((task) => task.taskId === open);
  const active = groups.some((group) => group.tasks.some((task) => runStatus(task) === 'running'));
  const toggleOutput = (id: string) => {
    setOpen(open === id ? undefined : id);
    if (!expanded) setShowFinished(undefined);
  };
  return (
    <TaskTimes active={active}>
      <div className="bg-tasks-panel" data-testid="bg-tasks-panel">
        {finished.length > 0 && (
          <button
            type="button"
            className="bg-task-history-toggle"
            aria-expanded={expanded}
            onClick={() => {
              setShowFinished(!expanded);
              if (expanded && finished.some((task) => task.taskId === open)) setOpen(undefined);
            }}
          >
            <ChevronDownIcon size={12} />
            <span className="bg-task-history-label">
              {t('bgTasks.finishedGroup', { count: finished.length })}
            </span>
          </button>
        )}
        {!active && !expanded && (
          <PanelEmpty
            icon={<LayersIcon />}
            title={t(groups.length ? 'bgTasks.noRunning' : 'bgTasks.workspaceEmpty')}
          />
        )}
        {groups.map((group) => {
          const running = group.tasks.filter((task) => runStatus(task) === 'running');
          const visible = expanded
            ? [...running, ...group.tasks.filter((task) => runStatus(task) !== 'running')]
            : running;
          if (!visible.length) return null;
          const title = revealBidi(sessions.find((s) => s.id === group.id)?.title ?? group.id);
          return (
            <section key={group.id} className="bg-task-group">
              <h2 className="bg-task-group-head">
                <LayersIcon />
                <span className="bg-task-session" title={t('bgTasks.otherSession', { title })}>
                  {title}
                </span>
                <TaskCount running={running.length} total={group.tasks.length} />
              </h2>
              <ul className="bg-task-list">
                {visible.map((task) => (
                  <TaskRow
                    key={task.taskId}
                    task={task}
                    output={{
                      expanded: open === task.taskId,
                      toggle: () => {
                        toggleOutput(task.taskId);
                      },
                    }}
                  />
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </TaskTimes>
  );
}
