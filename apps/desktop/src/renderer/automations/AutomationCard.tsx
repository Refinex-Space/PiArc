import { grantDetails } from '../../shared/automation-details.js';
import { useEffect, useState } from 'react';
import type { Item, AutomationSpec } from '@piarc/protocol';
import { useApp } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { useUi, baseName } from '../shell/ui.js';
import { ClockIcon } from '../shell/icons.js';
import { mutate, definition, object, request, scheduleText, isSpec } from './api.js';
import { useAutomationRevision } from './changes.js';
import { AutomationEditor } from './AutomationEditor.js';
export function AutomationCard({ item }: { item: Extract<Item, { type: 'dynamicToolCall' }> }) {
  const revision = useAutomationRevision();
  const { t, locale } = useApp(),
    ui = useUi();
  const owner = ui.view.kind === 'session' ? ui.view.id : undefined;
  const [data, setData] = useState<Record<string, unknown>>(),
    [error, fail] = useState(''),
    [busy, wait] = useState(false),
    [edit, setEdit] = useState(false),
    [amend, setAmend] = useState<AutomationSpec>(),
    [seq, refresh] = useState(0);
  const isProposal =
    item.tool === 'AutomationCreate' ||
    ['create', 'update', 'status', 'runNow', 'cancel', 'pauseMany'].includes(
      String(item.arguments.action),
    );
  useEffect(() => {
    let alive = true;
    if (owner && isProposal && item.status === 'completed')
      void request({ action: 'card', session: owner, call: item.itemId })
        .then((v) => {
          if (alive && object(v)) setData(v);
        })
        .catch((e: unknown) => {
          if (alive) fail(String(e));
        });
    return () => {
      alive = false;
    };
  }, [owner, item.itemId, item.status, isProposal, seq, revision]);
  if (!isProposal)
    return (
      <details className="automation-card">
        <summary>{t('automation.nav')}</summary>
        <pre className="tool-output">{item.output}</pre>
      </details>
    );
  const current = definition(data?.current) ? data.current : undefined;
  const cmd = object(data?.command) ? data.command : undefined;
  const s = current?.spec ?? amend ?? (isSpec(cmd?.spec) ? cmd.spec : undefined);
  async function act(action: 'confirm' | 'dismiss') {
    wait(true);
    try {
      await request({ action, id: data?.proposalId, ...(amend ? { spec: amend } : {}) });
      refresh((n) => n + 1);
    } catch (e) {
      fail(String(e));
    } finally {
      wait(false);
    }
  }
  async function manage(action: 'status' | 'runNow') {
    if (!current) return;
    wait(true);
    fail('');
    try {
      await mutate(action, {
        id: current.id,
        revision: current.revision,
        ...(action === 'status'
          ? { status: current.status === 'active' ? 'paused' : 'active' }
          : {}),
      });
      refresh((n) => n + 1);
    } catch (e) {
      fail(String(e));
    } finally {
      wait(false);
    }
  }
  return (
    <section className="automation-card" data-testid="automation-card">
      <h3>
        <ClockIcon /> {s?.title ?? t('automation.proposal')}
      </h3>
      {data?.state === 'pending' && <span className="muted">{t('automation.pending')}</span>}
      {data?.state === 'committed' && <span>{t('automation.applied')}</span>}
      {cmd && data?.state === 'pending' && cmd.action !== 'create' && (
        <div className="automation-proposed-change">
          {cmd.action === 'update' && object(cmd.patch) ? (
            grantDetails(cmd.patch, { t }, true).map((line, index) => <div key={index}>{line}</div>)
          ) : (
            <p>
              {cmd.action === 'status'
                ? t(
                    cmd.status === 'active'
                      ? 'automation.resume'
                      : cmd.status === 'paused'
                        ? 'automation.pause'
                        : cmd.status === 'archived'
                          ? 'automation.archive'
                          : 'automation.completed',
                  )
                : t(
                    cmd.action === 'runNow'
                      ? 'automation.runNow'
                      : cmd.action === 'cancel'
                        ? 'automation.cancelRun'
                        : 'automation.pauseListed',
                  )}
            </p>
          )}
        </div>
      )}
      {s && (
        <dl className="automation-facts">
          {[
            [t('automation.project'), baseName(s.workspace)],
            [t('automation.period'), scheduleText(s.schedule, t)],
            ...(current?.nextAt
              ? [
                  [
                    t('automation.next'),
                    new Intl.DateTimeFormat(locale, {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                      timeZone: s.schedule.timezone,
                    }).format(current.nextAt),
                  ],
                ]
              : []),
            [t('automation.zone'), s.schedule.timezone],
            [t('automation.target'), t(`automation.${s.target.kind}`)],
            [t('automation.permission'), t(`automation.${s.permission}`)],
            [t('automation.notify'), t(`automation.${s.notify}`)],
            [
              t('automation.end'),
              s.end.condition ??
                s.end.throughDate ??
                (s.end.maxRuns
                  ? t('automation.limitRuns', { count: s.end.maxRuns })
                  : s.end.durationMinutes
                    ? t('automation.duration') + ' ' + String(s.end.durationMinutes)
                    : t('automation.manual')),
            ],
          ].map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {data?.state === 'pending' && (
        <div className="dialog-actions">
          <Button variant="ghost" disabled={busy} onClick={() => void act('dismiss')}>
            {t('dialog.cancel')}
          </Button>
          {s && cmd?.action === 'create' && (
            <Button
              disabled={busy}
              onClick={() => {
                setEdit(true);
              }}
            >
              {t('automation.reviewProposal')}
            </Button>
          )}
          <Button variant="primary" loading={busy} onClick={() => void act('confirm')}>
            {t('automation.confirm')}
          </Button>
        </div>
      )}
      {data?.state === 'committed' && (
        <div className="dialog-actions">
          <Button
            onClick={() => {
              ui.show({ kind: 'automations', ...(current ? { taskId: current.id } : {}) });
            }}
          >
            {t('automation.open')}
          </Button>
          {current && ['active', 'paused'].includes(current.status) && (
            <>
              <Button
                disabled={busy}
                onClick={() => {
                  setEdit(true);
                }}
              >
                {t('automation.edit')}
              </Button>
              <Button disabled={busy} onClick={() => void manage('status')}>
                {t(current.status === 'active' ? 'automation.pause' : 'automation.resume')}
              </Button>
              <Button disabled={busy} onClick={() => void manage('runNow')}>
                {t('automation.runNow')}
              </Button>
            </>
          )}
        </div>
      )}
      {(data?.state === 'expired' || data?.state === 'unavailable') && (
        <p>{t('automation.expiredProposal')}</p>
      )}
      {(error || item.status === 'failed') && <p role="alert">{error || item.output}</p>}
      {edit && current && (
        <AutomationEditor
          record={current}
          onClose={() => {
            setEdit(false);
            refresh((n) => n + 1);
          }}
        />
      )}
      {edit && s && !current && (
        <AutomationEditor
          initialSpec={s}
          onSaveDraft={(v) => {
            setAmend(v);
            setEdit(false);
          }}
          onClose={() => {
            setEdit(false);
          }}
        />
      )}
    </section>
  );
}
