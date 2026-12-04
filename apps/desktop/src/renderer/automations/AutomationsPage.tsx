import { useCallback, useEffect, useRef, useState } from 'react';
import type { AutomationRecord, AutomationRun } from '@piarc/protocol';
import { Button } from '../app/Button.js';
import { SegmentedControl } from '../app/SegmentedControl.js';
import { useApp } from '../app/app-context.js';
import { useWorkspaces } from '../store/hooks.js';
import { baseName, useUi } from '../shell/ui.js';
import { ClockIcon, ComputerIcon, PlusIcon } from '../shell/icons.js';
import { Dialog } from '../shell/Dialog.js';
import { useAutomationRevision } from './changes.js';
import { AutomationEditor } from './AutomationEditor.js';
import { definition, mutate, page, request, run, scheduleText } from './api.js';

const statuses = [
  'active',
  'paused',
  'disabled',
  'archived',
  'completed',
  'expired',
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waitingForApproval',
  'needsAttention',
  'skipped',
  'succeeded',
  'failed',
  'cancelled',
] as const;
function stateKey(s: string) {
  return statuses.find((x) => x === s) ?? 'needsAttention';
}
export function AutomationsPage({ initialId }: { initialId?: string | undefined }) {
  const { t, locale } = useApp(),
    ui = useUi(),
    projects = useWorkspaces();
  const [tab, setTab] = useState<'tasks' | 'inbox' | 'history'>('tasks'),
    [query, search] = useState(''),
    [project, filterProject] = useState(''),
    [status, filterStatus] = useState('');
  const [items, setItems] = useState<AutomationRecord[]>([]),
    [runs, setRuns] = useState<AutomationRun[]>([]),
    [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true),
    [error, fail] = useState(''),
    [busy, working] = useState(false),
    [selected, select] = useState<string | undefined>(initialId),
    [selectedRun, selectRun] = useState<AutomationRun>(),
    [edit, setEdit] = useState<'new' | AutomationRecord>(),
    [limit, setLimit] = useState(50);
  const revision = useAutomationRevision();
  const ticket = useRef(0);
  const load = useCallback(async () => {
    const seq = ++ticket.current;
    try {
      const workspace = project || null;
      const pages = async <T,>(
        action: 'list' | 'runs',
        guard: (v: unknown) => v is T,
        cursor: (last: T) => Record<string, unknown>,
      ) => {
        const rows: T[] = [];
        let after: Record<string, unknown> = {};
        while (rows.length < limit) {
          const chunk = page(
            await request({
              action,
              workspace,
              ...(action === 'runs' ? { inbox: tab === 'inbox' } : {}),
              ...after,
              limit: 50,
            }),
            guard,
          );
          rows.push(...chunk);
          if (chunk.length < 50 || seq !== ticket.current) break;
          const last = chunk.at(-1);
          if (!last) break;
          after = cursor(last);
        }
        return rows;
      };
      const [definitions, history, inbox] = await Promise.all([
        pages('list', definition, (x) => ({ after: x.id })),
        pages('runs', run, (x) => ({ before: x.createdAt, beforeId: x.id })),
        request({ action: 'unread', workspace }),
      ]);
      if (seq !== ticket.current) return;
      setItems(definitions);
      setRuns(history);
      setSelectedResult(history);
      setUnread(typeof inbox === 'number' ? inbox : 0);
      fail('');
    } catch (e) {
      if (seq === ticket.current) fail(String(e));
    } finally {
      if (seq === ticket.current) setLoading(false);
    }
  }, [project, tab, limit]);
  function setSelectedResult(updated: AutomationRun[]) {
    selectRun((previous) =>
      previous ? (updated.find((r) => r.id === previous.id) ?? previous) : undefined,
    );
  }
  useEffect(() => {
    void load();
    return () => {
      ticket.current++;
    };
  }, [load, revision]);
  const [detailTask, setDetailTask] = useState<AutomationRecord>();
  const [detailRuns, setDetailRuns] = useState<AutomationRun[]>([]);
  useEffect(() => {
    let current = true;
    if (selected)
      void Promise.all([
        request({ action: 'get', id: selected }),
        request({ action: 'runs', id: selected, limit: 5 }),
      ])
        .then(([task, entries]) => {
          if (!current) return;
          if (!definition(task)) throw Error('Invalid scheduled task');
          setDetailTask(task);
          setDetailRuns(page(entries, run));
        })
        .catch((e: unknown) => {
          if (current) fail(String(e));
        });
    return () => {
      current = false;
    };
  }, [selected, revision]);
  const d =
    items.find((i) => i.id === selected) ??
    (selected && detailTask?.id === selected ? detailTask : undefined);
  async function act(action: string, fields: Record<string, unknown>) {
    working(true);
    try {
      await mutate(action, fields);
      await load();
    } catch (e) {
      fail(String(e));
    } finally {
      working(false);
    }
  }
  const time = (ms: number | undefined | null, zone: string) =>
    ms == null
      ? t('automation.none')
      : new Intl.DateTimeFormat(locale, {
          timeZone: zone,
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(ms);
  const visible = items.filter(
    (d) =>
      (!status || d.status === status) &&
      (d.spec.title + ' ' + d.spec.prompt)
        .toLocaleLowerCase(locale)
        .includes(query.toLocaleLowerCase(locale)),
  );
  const viewRun = (r: AutomationRun) => {
    selectRun(r);
    if (r.unread) void act('read', { runId: r.id });
  };
  return (
    <main
      aria-label={t('automation.nav')}
      className="automation-page"
      data-testid="automations-page"
    >
      <div className="automation-content">
        <h1 className="visually-hidden">{t('automation.nav')}</h1>
        <header className="automation-heading">
          <SegmentedControl
            aria-label={t('automation.nav')}
            options={['tasks', 'inbox', 'history'] as const}
            value={tab}
            onChange={setTab}
            labelOf={(v) =>
              v === 'inbox' && unread
                ? t('automation.inboxCount', { count: unread })
                : t(`automation.${v}`)
            }
          />
          <Button
            variant="primary"
            onClick={() => {
              setEdit('new');
            }}
          >
            <PlusIcon />
            {t('automation.new')}
          </Button>
        </header>
        {(items.length > 0 || project || query || status || runs.length > 0) && (
          <div className="automation-toolbar">
            {tab === 'tasks' && (
              <input
                type="search"
                value={query}
                onChange={(e) => {
                  search(e.target.value);
                }}
                aria-label={t('automation.search')}
                placeholder={t('automation.search')}
              />
            )}
            <select
              aria-label={t('automation.project')}
              value={project}
              onChange={(e) => {
                filterProject(e.target.value);
              }}
            >
              <option value="">{t('automation.allProjects')}</option>
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.displayName}
                </option>
              ))}
            </select>
            {tab === 'tasks' && (
              <select
                aria-label={t('automation.status')}
                value={status}
                onChange={(e) => {
                  filterStatus(e.target.value);
                }}
              >
                <option value="">{t('automation.allStatus')}</option>
                {(['active', 'paused', 'completed', 'disabled', 'expired'] as const).map((s) => (
                  <option key={s} value={s}>
                    {t(`automation.${s}`)}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}
        {tab === 'tasks' &&
          project &&
          items.filter((row) => row.status === 'active').length > 1 && (
            <Button
              size="small"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void act('pauseMany', {
                  workspace: project,
                  targets: items
                    .filter((row) => row.status === 'active')
                    .map(({ id, revision }) => ({ id, revision })),
                })
              }
            >
              {t('automation.pauseListed')}
            </Button>
          )}
        {error && (
          <div role="alert" className="automation-error">
            {error} <Button onClick={() => void load()}>{t('automation.retry')}</Button>
          </div>
        )}
        {loading ? (
          <p role="status">{t('automation.loading')}</p>
        ) : tab === 'tasks' ? (
          <div className="automation-list">
            {visible.map((row) => (
              <button
                className="automation-row"
                key={row.id}
                onClick={() => {
                  select(row.id);
                }}
              >
                <span className="automation-icon">
                  <ClockIcon />
                </span>
                <span>
                  <strong>{row.spec.title}</strong>
                  <small>
                    {baseName(row.spec.workspace)} · {t(`automation.${row.spec.target.kind}`)}
                  </small>
                </span>
                <span>
                  <span>{scheduleText(row.spec.schedule, t)}</span>
                  <small>{time(row.nextAt, row.spec.schedule.timezone)}</small>
                </span>
                <span>{t(`automation.${stateKey(row.status)}`)}</span>
              </button>
            ))}
            {!visible.length && !error && (
              <div className="automation-empty">
                <span className="automation-empty-icon" aria-hidden="true">
                  <ClockIcon />
                </span>
                <h2>{t(query || project || status ? 'automation.noMatch' : 'automation.empty')}</h2>
                {query || project || status ? (
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() => {
                      search('');
                      filterProject('');
                      filterStatus('');
                    }}
                  >
                    {t('automation.clearFilters')}
                  </Button>
                ) : (
                  <p>{t('automation.emptyHelp')}</p>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="automation-list">
            {runs.map((r) => (
              <button
                className="automation-row"
                key={r.id}
                onClick={() => {
                  viewRun(r);
                }}
              >
                <span className="automation-icon">
                  <ClockIcon />
                </span>
                <span>
                  <strong>{r.snapshot.title}</strong>
                  <small>{r.summary ?? t('automation.pendingResult')}</small>
                </span>
                <span>{time(r.scheduledAt, r.snapshot.schedule.timezone)}</span>
                <span>{t(`automation.${stateKey(r.status)}`)}</span>
              </button>
            ))}
            {!runs.length && !error && (
              <div className="automation-empty">
                <span className="automation-empty-icon" aria-hidden="true">
                  <ClockIcon />
                </span>
                <h2>{t(tab === 'inbox' ? 'automation.inboxEmpty' : 'automation.noRuns')}</h2>
                <p>{t(tab === 'inbox' ? 'automation.inboxHelp' : 'automation.historyHelp')}</p>
              </div>
            )}
          </div>
        )}
        {(tab === 'tasks' ? items : runs).length >= limit && (
          <Button
            onClick={() => {
              setLimit((n) => n + 50);
            }}
          >
            {t('automation.more')}
          </Button>
        )}
        {items.length > 0 && (
          <p className="automation-local">
            <ComputerIcon />
            {t('automation.local')}
          </p>
        )}
        {d && !edit && (
          <Dialog
            labelledBy="automation-detail-title"
            onCancel={() => {
              select(undefined);
            }}
            testId="automation-detail"
          >
            <h2 className="dialog-title" id="automation-detail-title">
              {d.spec.title}
            </h2>
            <p className="automation-instruction">{d.spec.prompt}</p>
            <dl className="automation-facts">
              {[
                [t('automation.project'), baseName(d.spec.workspace)],
                [t('automation.period'), scheduleText(d.spec.schedule, t)],
                [t('automation.zone'), d.spec.schedule.timezone],
                [t('automation.next'), time(d.nextAt, d.spec.schedule.timezone)],
                [t('automation.target'), t(`automation.${d.spec.target.kind}`)],
                [t('automation.permission'), t(`automation.${d.spec.permission}`)],
                [t('automation.notify'), t(`automation.${d.spec.notify}`)],
                [
                  t('automation.end'),
                  d.spec.end.condition ??
                    d.spec.end.throughDate ??
                    (d.spec.end.maxRuns
                      ? t('automation.limitRuns', { count: d.spec.end.maxRuns })
                      : d.spec.end.durationMinutes
                        ? t('automation.intervalText', { count: d.spec.end.durationMinutes })
                        : t('automation.manual')),
                ],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            {detailTask?.id === d.id && detailRuns.length > 0 && (
              <details className="automation-task-history">
                <summary>{t('automation.history')}</summary>
                {detailRuns.map((entry) => (
                  <Button
                    key={entry.id}
                    variant="ghost"
                    onClick={() => {
                      select(undefined);
                      viewRun(entry);
                    }}
                  >
                    {time(entry.scheduledAt, entry.snapshot.schedule.timezone)} ·{' '}
                    {t(`automation.${stateKey(entry.status)}`)}
                  </Button>
                ))}
              </details>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="dialog-actions">
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void act('status', { id: d.id, revision: d.revision, status: 'archived' })
                }
              >
                {t('automation.archive')}
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  setEdit(d);
                }}
              >
                {t('automation.edit')}
              </Button>
              {['active', 'paused'].includes(d.status) && (
                <>
                  <Button
                    disabled={busy}
                    onClick={() =>
                      void act('status', {
                        id: d.id,
                        revision: d.revision,
                        status: d.status === 'active' ? 'paused' : 'active',
                      })
                    }
                  >
                    {t(d.status === 'active' ? 'automation.pause' : 'automation.resume')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void act('runNow', { id: d.id, revision: d.revision })}
                  >
                    {t('automation.runNow')}
                  </Button>
                </>
              )}
              <Button
                onClick={() => {
                  select(undefined);
                }}
              >
                {t('automation.close')}
              </Button>
            </div>
          </Dialog>
        )}
        {edit && (
          <AutomationEditor
            {...(edit === 'new' ? {} : { record: edit })}
            onClose={() => {
              setEdit(undefined);
              void load();
            }}
          />
        )}
        {selectedRun && (
          <Dialog
            labelledBy="automation-run-title"
            onCancel={() => {
              selectRun(undefined);
            }}
            testId="automation-run"
          >
            <h2 className="dialog-title" id="automation-run-title">
              {selectedRun.snapshot.title}
            </h2>
            <p>
              {t(`automation.${stateKey(selectedRun.status)}`)} ·{' '}
              {time(selectedRun.scheduledAt, selectedRun.snapshot.schedule.timezone)}
            </p>
            <p className="automation-instruction">
              {selectedRun.summary ?? t('automation.pendingResult')}
            </p>
            <dl className="automation-facts">
              {[
                [t('automation.project'), baseName(selectedRun.snapshot.workspace)],
                [
                  t('automation.model'),
                  selectedRun.model
                    ? selectedRun.model.provider + ' / ' + selectedRun.model.id
                    : t('automation.none'),
                ],
                [t('automation.usedRequests'), String(selectedRun.requests)],
                [t('automation.revisionLabel'), String(selectedRun.revision)],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <div className="dialog-actions">
              {selectedRun.sessionId && (
                <Button
                  onClick={() => {
                    const id = selectedRun.sessionId;
                    if (id)
                      void window.piarc
                        .resumeSession(id)
                        .then(() => {
                          ui.show({ kind: 'session', id });
                        })
                        .catch((e: unknown) => {
                          fail(String(e));
                        });
                  }}
                >
                  {t('automation.openSession')}
                </Button>
              )}
              {['queued', 'preparing', 'dispatching', 'running', 'waitingForApproval'].includes(
                selectedRun.status,
              ) && (
                <Button
                  disabled={busy}
                  onClick={() => void act('cancel', { runId: selectedRun.id })}
                >
                  {t('automation.cancelRun')}
                </Button>
              )}
              <Button
                onClick={() => {
                  selectRun(undefined);
                }}
              >
                {t('automation.close')}
              </Button>
            </div>
          </Dialog>
        )}
      </div>
    </main>
  );
}
