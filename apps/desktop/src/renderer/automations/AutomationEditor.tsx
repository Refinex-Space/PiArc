import { useEffect, useRef, useState } from 'react';
import type {
  AutomationRecord,
  AutomationSpec,
  AutomationSchedule,
  EffortLevel,
} from '@piarc/protocol';
import { Button } from '../app/Button.js';
import { SegmentedControl } from '../app/SegmentedControl.js';
import { useApp } from '../app/app-context.js';
import { Dialog } from '../shell/Dialog.js';
import { useSessions, useWorkspaces } from '../store/hooks.js';
import { ResourceFields } from './AutomationResources.js';
import { ScheduleDatePicker } from './ScheduleDatePicker.js';
import { parseSettings, type CatalogEntry } from '../settings/provider-form.js';
import { mutate, changedFields } from './api.js';
const periods = ['once', 'daily', 'weekly', 'monthly', 'interval', 'custom'] as const;
const week = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const dateText = (d: Date) =>
  [
    String(d.getFullYear()),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
const taskZones = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])];

function initial(workspace: string): AutomationSpec {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return {
    workspace,
    title: '',
    prompt: '',
    target: { kind: 'standalone', worktree: false },
    schedule: {
      start: dateText(d) + 'T09:00',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      trigger: { kind: 'calendar', rrule: 'FREQ=DAILY' },
    },
    end: {},
    budget: { requests: 8, toolCalls: 32, timeoutMinutes: 30 },
    permission: 'readOnly',
    notify: 'findings',
    misfire: 'skip',
    overlap: 'skip',
  };
}
function mode(s: AutomationSchedule): (typeof periods)[number] {
  if (s.trigger.kind !== 'calendar') return s.trigger.kind;
  const rule = s.trigger.rrule;
  if (rule === 'FREQ=DAILY') return 'daily';
  if (/^FREQ=WEEKLY;BYDAY=(?:MO|TU|WE|TH|FR|SA|SU)(?:,(?:MO|TU|WE|TH|FR|SA|SU))*$/u.test(rule))
    return 'weekly';
  if (/^FREQ=MONTHLY;BYMONTHDAY=\d+$/u.test(rule)) return 'monthly';
  return 'custom';
}
function aligned(start: string, days: readonly string[], monthday: number | undefined): string {
  if (!start || (!days.length && monthday === undefined)) return start;
  const d = new Date(start.slice(0, 10) + 'T12:00:00Z');
  if (!Number.isFinite(d.getTime())) return start;
  for (let i = 0; i < 63; i++) {
    if (
      monthday === undefined
        ? days.includes(week[(d.getUTCDay() + 6) % 7] ?? '')
        : d.getUTCDate() === monthday
    )
      return d.toISOString().slice(0, 10) + start.slice(10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return start;
}
export function AutomationEditor({
  record,
  initialSpec,
  onClose,
  onSaveDraft,
}: {
  record?: AutomationRecord;
  initialSpec?: AutomationSpec;
  onClose: () => void;
  onSaveDraft?: (s: AutomationSpec) => void;
}) {
  const { t, locale } = useApp();
  const projects = useWorkspaces(),
    sessions = useSessions();
  const [draft, set] = useState(
    () => initialSpec ?? record?.spec ?? initial(projects[0]?.path ?? ''),
  );
  const [freq, frequency] = useState(() => mode(draft.schedule));
  const rule =
    draft.schedule.trigger.kind === 'calendar' ? draft.schedule.trigger.rrule : 'FREQ=DAILY';
  const [days, setDays] = useState(() =>
    freq === 'weekly' ? (rule.split('=')[2]?.split(',') ?? []) : week.slice(0, 5),
  );
  const [monthday, setMonth] = useState(() =>
    freq === 'monthly' ? Number(rule.split('=').at(-1)) : 1,
  );
  const [minutes, setMinutes] = useState(() =>
    draft.schedule.trigger.kind === 'interval' ? draft.schedule.trigger.minutes : 10,
  );
  const [advancedRule, setRule] = useState(rule);
  const [end, setEnd] = useState<'manual' | 'count' | 'date' | 'duration' | 'condition'>(() =>
    draft.end.condition
      ? 'condition'
      : draft.end.throughDate
        ? 'date'
        : draft.end.maxRuns
          ? 'count'
          : draft.end.durationMinutes
            ? 'duration'
            : 'manual',
  );
  const [endChanged, setEndChanged] = useState(false);
  const [endValue, setEndValue] = useState(
    String(
      draft.end.condition ??
        draft.end.throughDate ??
        draft.end.maxRuns ??
        draft.end.durationMinutes ??
        '',
    ),
  );
  const [expiry, setExpiry] = useState(draft.end.durationMinutes ?? 120);
  const [busy, pending] = useState(false),
    [error, fail] = useState(''),
    [times, preview] = useState<number[]>([]),
    [previewError, invalid] = useState('');
  const token = useRef(crypto.randomUUID());
  const key = useRef('');
  const patch = (v: Partial<AutomationSpec>) => {
    set((old) => ({ ...old, ...v }));
  };
  const schedule: AutomationSchedule = {
    ...draft.schedule,
    start: aligned(
      draft.schedule.start,
      freq === 'weekly' ? days : [],
      freq === 'monthly' ? monthday : undefined,
    ),
    trigger:
      freq === 'once'
        ? { kind: 'once' }
        : freq === 'interval'
          ? { kind: 'interval', minutes }
          : {
              kind: 'calendar',
              rrule:
                freq === 'daily'
                  ? 'FREQ=DAILY'
                  : freq === 'weekly'
                    ? 'FREQ=WEEKLY;BYDAY=' + days.join(',')
                    : freq === 'monthly'
                      ? 'FREQ=MONTHLY;BYMONTHDAY=' + String(monthday)
                      : advancedRule,
            },
  };
  const stop = { ...draft.end };
  if (endChanged) {
    delete stop.condition;
    delete stop.throughDate;
    delete stop.durationMinutes;
    delete stop.maxRuns;
    if (end === 'condition') {
      stop.condition = endValue;
      stop.durationMinutes = expiry;
      if (draft.end.maxRuns) stop.maxRuns = draft.end.maxRuns;
      if (draft.end.throughDate) stop.throughDate = draft.end.throughDate;
    } else if (end === 'count') stop.maxRuns = Number(endValue);
    else if (end === 'date') stop.throughDate = endValue;
    else if (end === 'duration') stop.durationMinutes = Number(endValue);
  }
  const effective = { ...draft, schedule, end: stop };
  const previewKey = JSON.stringify({ action: 'preview', schedule, end: stop });
  useEffect(() => {
    let alive = true;
    preview([]);
    invalid('');
    const timer = setTimeout(() => {
      void window.piarc
        .automationRequest(previewKey)
        .then((raw) => {
          if (!alive) return;
          const value: unknown = JSON.parse(raw);
          if (!Array.isArray(value) || !value.every((x) => typeof x === 'number'))
            throw Error('Invalid time preview');
          preview(value);
          if (!value.length) invalid(t('automation.noFuture'));
        })
        .catch((e: unknown) => {
          if (alive) invalid(String(e));
        });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [previewKey, t]);
  async function save() {
    pending(true);
    fail('');
    try {
      if (onSaveDraft) {
        onSaveDraft(effective);
        return;
      }
      const fields = record
        ? { id: record.id, revision: record.revision, patch: changedFields(record.spec, effective) }
        : { spec: effective };
      const fingerprint = JSON.stringify(fields);
      if (key.current !== fingerprint) {
        key.current = fingerprint;
        token.current = crypto.randomUUID();
      }
      await mutate(record ? 'update' : 'create', fields, token.current);
      onClose();
    } catch (e) {
      fail(String(e));
    } finally {
      pending(false);
    }
  }
  const target = draft.target;
  const [expanded, setExpanded] = useState(false);
  const [catalog, setCatalog] = useState<CatalogEntry[]>();
  const readCatalog = () => {
    if (catalog !== undefined) return;
    void window.piarc
      .providerSettings()
      .then((text) => {
        setCatalog(parseSettings(text).catalogModels);
      })
      .catch((e: unknown) => {
        fail(String(e));
      });
  };
  const choice =
    target.kind === 'standalone' && target.model
      ? JSON.stringify([target.model.provider, target.model.id])
      : '';

  return (
    <Dialog
      wide
      labelledBy="automation-editor-title"
      onCancel={onClose}
      testId="automation-editor"
      className="automation-editor"
    >
      <h2 className="dialog-title" id="automation-editor-title">
        {t(record ? 'automation.edit' : 'automation.new')}
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="automation-fields">
          <label>
            {t('automation.name')}
            <input
              data-autofocus
              required
              maxLength={80}
              value={draft.title}
              onChange={(e) => {
                patch({ title: e.target.value });
              }}
            />
          </label>
          <label>
            {t('automation.prompt')}
            <textarea
              required
              rows={3}
              maxLength={8000}
              value={draft.prompt}
              onChange={(e) => {
                patch({ prompt: e.target.value });
              }}
            />
          </label>
          <label>
            {t('automation.project')}
            <select
              required
              disabled={!!record}
              value={draft.workspace}
              onChange={(e) => {
                patch({
                  workspace: e.target.value,
                  resources: { skills: [], mcp: [] },
                  ...(target.kind === 'thread'
                    ? { target: { kind: 'thread', sessionId: '' } as const }
                    : {}),
                });
              }}
            >
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.displayName}
                </option>
              ))}
            </select>
          </label>
          <SegmentedControl
            options={['standalone', 'thread'] as const}
            value={target.kind}
            onChange={(kind) => {
              patch({
                target:
                  kind === 'standalone'
                    ? { kind, worktree: false }
                    : {
                        kind,
                        sessionId: sessions.find((s) => s.workspace === draft.workspace)?.id ?? '',
                      },
                permission: 'readOnly',
              });
            }}
            labelOf={(k) => t(`automation.${k}`)}
            aria-label={t('automation.target')}
          />
          {target.kind === 'thread' ? (
            <label>
              {t('automation.thread')}
              <select
                required
                value={target.sessionId}
                onChange={(e) => {
                  patch({ target: { ...target, sessionId: e.target.value } });
                }}
              >
                <option value="">{t('automation.choose')}</option>
                {sessions
                  .filter((s) => s.workspace === draft.workspace && !s.archived)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title ?? s.id}
                    </option>
                  ))}
              </select>
            </label>
          ) : (
            <label className="automation-check">
              <input
                type="checkbox"
                checked={target.worktree}
                onChange={(e) => {
                  patch({
                    target: { ...target, worktree: e.target.checked },
                    ...(!e.target.checked ? { permission: 'readOnly' } : {}),
                  });
                }}
              />
              {t('automation.worktree')}
            </label>
          )}
          <div className="automation-columns">
            <label>
              {t('automation.period')}
              <select
                value={freq}
                onChange={(e) => {
                  frequency(e.target.value as typeof freq);
                }}
              >
                {periods.map((k) => (
                  <option key={k} value={k}>
                    {t(`automation.${k}`)}
                  </option>
                ))}
              </select>
            </label>
            <ScheduleDatePicker
              value={draft.schedule.start}
              withTime
              zone={draft.schedule.timezone}
              label={t('automation.start')}
              testId="schedule-start-picker"
              onChange={(start) => {
                patch({ schedule: { ...draft.schedule, start } });
              }}
            />
          </div>
          {freq === 'weekly' && (
            <div className="automation-week">
              {week.map((day, i) => (
                <Button
                  size="small"
                  key={day}
                  aria-pressed={days.includes(day)}
                  variant={days.includes(day) ? 'secondary' : 'ghost'}
                  onClick={() => {
                    setDays(week.filter((w) => (w === day ? !days.includes(w) : days.includes(w))));
                  }}
                >
                  {new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(
                    Date.UTC(2024, 0, 1 + i),
                  )}
                </Button>
              ))}
            </div>
          )}
          {freq === 'interval' && (
            <label>
              {t('automation.minutes')}
              <input
                required
                type="number"
                min={5}
                max={10080}
                value={minutes}
                onChange={(e) => {
                  setMinutes(e.target.valueAsNumber);
                }}
              />
            </label>
          )}
          {freq === 'monthly' && (
            <label>
              {t('automation.day')}
              <input
                required
                inputMode="numeric"
                pattern="[0-9]{1,2}"
                value={String(monthday || '')}
                onChange={(e) => {
                  setMonth(Number(e.target.value));
                }}
              />
            </label>
          )}
          {freq === 'custom' && (
            <label>
              {t('automation.rule')}
              <input
                required
                value={advancedRule}
                onChange={(e) => {
                  setRule(e.target.value);
                }}
              />
            </label>
          )}
          <div className="automation-columns">
            <label>
              {t('automation.zone')}
              <select
                value={draft.schedule.timezone}
                onChange={(e) => {
                  patch({ schedule: { ...draft.schedule, timezone: e.target.value } });
                }}
              >
                {(taskZones.includes(draft.schedule.timezone)
                  ? taskZones
                  : [...taskZones, draft.schedule.timezone]
                ).map((z) => (
                  <option key={z}>{z}</option>
                ))}
              </select>
            </label>
            <label>
              {t('automation.end')}
              <select
                value={end}
                onChange={(e) => {
                  setEndChanged(true);
                  setEnd(e.target.value as typeof end);
                  setEndValue('');
                }}
              >
                {(['manual', 'count', 'date', 'duration', 'condition'] as const).map((k) => (
                  <option key={k} value={k}>
                    {t(`automation.${k}`)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {end === 'date' ? (
            <ScheduleDatePicker
              value={endValue}
              zone={draft.schedule.timezone}
              label={t('automation.date')}
              testId="schedule-end-picker"
              onChange={(date) => {
                setEndChanged(true);
                setEndValue(date);
              }}
            />
          ) : (
            end !== 'manual' && (
              <label>
                {t(`automation.${end}`)}
                <input
                  required
                  type={end === 'condition' ? 'text' : 'number'}
                  min={1}
                  value={endValue}
                  onChange={(e) => {
                    setEndChanged(true);
                    setEndValue(e.target.value);
                  }}
                />
              </label>
            )
          )}
          {end === 'condition' && (
            <label>
              {t('automation.duration')}
              <input
                required
                type="number"
                min={1}
                max={525600}
                value={expiry}
                onChange={(e) => {
                  setEndChanged(true);
                  setExpiry(e.target.valueAsNumber);
                }}
              />
            </label>
          )}
          <div className="automation-preview">
            <strong>{t('automation.preview')}</strong>
            <div>
              {previewError ||
                times
                  .map((ms) =>
                    new Intl.DateTimeFormat(locale, {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                      timeZone: schedule.timezone,
                    }).format(ms),
                  )
                  .join(' · ')}
            </div>
          </div>
          <details
            onToggle={(e) => {
              setExpanded(e.currentTarget.open);
              if (e.currentTarget.open) readCatalog();
            }}
          >
            <summary>{t('automation.advanced')}</summary>
            <div className="automation-columns">
              {target.kind === 'standalone' && (
                <>
                  <label>
                    {t('automation.model')}
                    <select
                      value={choice}
                      onChange={(e) => {
                        const pick = catalog?.find(
                          (m) => JSON.stringify([m.provider, m.id]) === e.target.value,
                        );
                        patch({
                          target: {
                            ...target,
                            model: pick ? { provider: pick.provider, id: pick.id } : null,
                            effort: null,
                          },
                        });
                      }}
                    >
                      <option value="">{t('automation.default')}</option>
                      {choice &&
                        !catalog?.some((m) => JSON.stringify([m.provider, m.id]) === choice) &&
                        target.model && (
                          <option value={choice}>
                            {target.model.provider} / {target.model.id}
                          </option>
                        )}
                      {catalog?.map((m) => (
                        <option
                          key={JSON.stringify([m.provider, m.id])}
                          value={JSON.stringify([m.provider, m.id])}
                        >
                          {m.provider} / {m.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t('automation.effort')}
                    <select
                      value={target.effort ?? ''}
                      onChange={(e) => {
                        patch({
                          target: {
                            ...target,
                            effort: e.target.value ? (e.target.value as EffortLevel) : null,
                          },
                        });
                      }}
                    >
                      <option value="">{t('automation.default')}</option>
                      {(['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const).map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              {expanded && (
                <ResourceFields
                  workspace={draft.workspace}
                  selection={draft.resources ?? { skills: [], mcp: [] }}
                  onChange={(resources) => {
                    patch({ resources });
                  }}
                />
              )}
              <label>
                {t('automation.retries')}
                <select
                  value={draft.retryLimit ?? 1}
                  onChange={(e) => {
                    patch({ retryLimit: Number(e.target.value) });
                  }}
                >
                  {[0, 1, 2].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('automation.permission')}
                <select
                  value={draft.permission}
                  onChange={(e) => {
                    patch({ permission: e.target.value as AutomationSpec['permission'] });
                  }}
                >
                  <option value="readOnly">{t('automation.readOnly')}</option>
                  <option
                    disabled={target.kind !== 'standalone' || !target.worktree}
                    value="worktreeEdits"
                  >
                    {t('automation.worktreeEdits')}
                  </option>
                </select>
              </label>
              {(['notify', 'overlap', 'misfire'] as const).map((k) => (
                <label key={k}>
                  {t(`automation.${k}`)}
                  <select
                    value={draft[k]}
                    onChange={(e) => {
                      patch({ [k]: e.target.value });
                    }}
                  >
                    {(
                      {
                        notify: ['findings', 'failures', 'attention', 'always', 'silent'],
                        overlap: ['skip', 'coalesce'],
                        misfire: ['skip', 'latest', 'lastThree'],
                      } as const
                    )[k].map((v) => (
                      <option key={v} value={v}>
                        {t(`automation.${v}`)}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              {(
                [
                  'requests',
                  'toolCalls',
                  'timeoutMinutes',
                  'maxCostCents',
                  'dailyRequests',
                  'monthlyRequests',
                ] as const
              ).map((k) => (
                <label key={k}>
                  {t(`automation.${k}`)}
                  <input
                    type="number"
                    required={['requests', 'toolCalls', 'timeoutMinutes'].includes(k)}
                    min={1}
                    value={draft.budget[k] ?? ''}
                    onChange={(e) => {
                      patch({
                        budget: {
                          ...draft.budget,
                          [k]: e.target.value === '' ? null : e.target.valueAsNumber,
                        },
                      });
                    }}
                  />
                </label>
              ))}
            </div>
          </details>
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="dialog-actions">
          <Button onClick={onClose}>{t('dialog.cancel')}</Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            disabled={!times.length || !draft.workspace}
          >
            {t('automation.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
