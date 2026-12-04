import { useEffect, useState } from 'react';
import type { SessionGoal } from '@piarc/protocol';
import { useApp } from '../app/app-context.js';
import { useElapsedText, useNow } from '../transcript/rows/common.js';
import { CaretDownGlyph, CheckGlyph, PauseGlyph, GoalIcon } from '../shell/icons.js';
import { GoalContractEditor } from './GoalContractEditor.js';
import type { GoalView as View } from './use-goal.js';

interface TimelineEntry {
  id: string;
  version: number;
  revision: number;
  at: number;
  status: SessionGoal['status'];
  reason: string;
}
function GoalHistory({ g, id }: { g?: SessionGoal; id: string }) {
  const { t, format } = useApp();
  const [open, setOpen] = useState(!g),
    [rows, setRows] = useState<TimelineEntry[]>([]),
    [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    if (open) {
      void window.piarc
        .goalRequest(id, JSON.stringify({ action: 'history' }))
        .then((raw) => {
          const value: unknown = JSON.parse(raw);
          if (!Array.isArray(value)) throw new Error('Invalid goal history');
          const records = value.filter(
            (entry: unknown): entry is TimelineEntry =>
              !!entry &&
              typeof entry === 'object' &&
              'id' in entry &&
              (!g || entry.id === g.id) &&
              'version' in entry &&
              typeof entry.version === 'number' &&
              'status' in entry &&
              typeof entry.status === 'string' &&
              'at' in entry &&
              typeof entry.at === 'number',
          );
          if (live) {
            setRows(records);
            setError(false);
          }
        })
        .catch(() => {
          if (live) setError(true);
        });
    }
    return () => {
      live = false;
    };
  }, [open, id, g?.id, g?.version]);
  return (
    <details
      className="goal-history"
      open={open}
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
      }}
    >
      <summary>{t('goal.history')}</summary>
      {error ? <p>{t('goal.historyError')}</p> : null}
      <ol>
        {rows.map((r) => (
          <li key={r.id + String(r.version)}>
            <span>
              {t(`goal.status.${r.status}`)} · {t('goal.revision', { revision: r.revision })}
            </span>
            <time>{format.dateTime(r.at)}</time>
          </li>
        ))}
      </ol>
    </details>
  );
}
function Proposal({ v, g }: { v: View; g: SessionGoal }) {
  const { t, format } = useApp(),
    p = g.proposal;
  if (!p) return null;
  const actions = ['edit', 'pause', 'resume', 'clear', 'cancel'] as const;
  const control = actions.find((a) => a === p.action);
  if (!control) return null;
  return (
    <div className="goal-proposal">
      <strong>{t('goal.proposal', { action: t(`goal.${control}`) })}</strong>
      {p.contract ? (
        <>
          <p>{p.contract.objective}</p>
          <p>{p.contract.constraints}</p>
          <ul>
            {p.contract.criteria.map((c) => (
              <li key={c.id}>
                {c.text} · {t(`goal.method.${c.method}`)} {c.target} {c.platform}
              </li>
            ))}
          </ul>
          <span>
            {t('goal.proposedBudget', {
              turns: p.contract.budget.turns,
              tokens: p.contract.budget.tokens,
              minutes: p.contract.budget.minutes,
            })}
          </span>
          <small>
            {t('goal.proposalLimits', {
              mode: t(p.contract.budget.strictTokens ? 'goal.strict' : 'goal.metered'),
              cost:
                p.contract.budget.maxCostMicros == null
                  ? t('goal.noCostCap')
                  : format.number(p.contract.budget.maxCostMicros / 1000000, {
                      style: 'currency',
                      currency: 'USD',
                      maximumFractionDigits: 6,
                    }),
              credits: p.contract.budget.mediaCredits ?? 0,
            })}
          </small>
        </>
      ) : null}
      <div className="goal-actions">
        <button disabled={v.busy} onClick={() => void v.change('dismissProposal')}>
          {t('dialog.cancel')}
        </button>
        <button
          className="button button-primary"
          disabled={v.busy}
          onClick={() => void v.change('acceptProposal', { proposalId: p.id })}
        >
          {t('goal.acceptProposal')}
        </button>
      </div>
    </div>
  );
}
function GoalSpend({ g }: { g: SessionGoal }) {
  const { t, format } = useApp();
  if (!g.tokens && g.reservedTokens > 0)
    return <small>{t('goal.spendPending', { count: g.requests })}</small>;
  if (g.unpricedRequests === g.requests || (!g.tokens && g.unconfirmedTokens))
    return <small>{t('goal.unpriced', { count: g.requests })}</small>;
  const cost = format.number((g.estimatedCostMicros ?? 0) / 1000000, {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 6,
  });
  return (
    <small>{t('goal.spend', { count: g.requests, cost, unknown: g.unpricedRequests ?? 0 })}</small>
  );
}

function GoalElapsed({ g }: { g: SessionGoal }) {
  const elapsed = useElapsedText(),
    now = useNow(1000, g.executingSince != null && g.status === 'active');
  const ms =
    g.activeMs +
    (g.executingSince != null && g.status === 'active' ? Math.max(0, now - g.executingSince) : 0);
  return <small>{elapsed(ms)}</small>;
}
export function GoalTray({ v }: { v: View }) {
  const { t, format } = useApp(),
    g = v.goal;
  const [ack, setAck] = useState(false);
  const [show, setShow] = useState<string | null>(null);
  if (v.archive)
    return (
      <section className="goal-tray" data-testid="goal-history">
        <GoalHistory id={v.id} />
        <button
          onClick={() => {
            v.setArchive(false);
          }}
        >
          {t('dialog.cancel')}
        </button>
      </section>
    );
  if (!g && !v.draft) return null;
  const active =
      g?.status === 'active' ||
      g?.status === 'awaitingApproval' ||
      (g?.status === 'awaitingUserInput' && g.turnId != null),
    resumable =
      g &&
      ['paused', 'interrupted', 'blocked', 'budgetLimited', 'awaitingUserInput'].includes(g.status);
  const reasonKey = g?.reason;
  const knownReasons = [
    'draft',
    'started',
    'resumed',
    'revised',
    'verified',
    'humanReview',
    'requestBudget',
    'budgetExhausted',
    'userPaused',
    'userOperation',
    'noProgress',
    'quota',
    'auth',
    'network',
    'rateLimit',
    'provider',
    'sessionBusy',
    'checkoutChanged',
    'deliveryUnknown',
    'hostLost',
    'sessionClosed',
    'evaluating',
    'reviewReceived',
    'cancelled',
    'goalBlocker',
    'completionProposed',
    'progressReported',
    'inconclusive',
    'evidenceUnavailable',
    'auditUnavailable',
    'waitingTask',
    'waitingForApproval',
    'waitingForInput',
    'toolBudget',
    'runtimeInterrupted',
    'uncertainBudget',
    'mediaBudget',
    'uncertainAcknowledged',
    'branchChanged',
  ] as const;
  const key = knownReasons.find((k) => k === reasonKey);
  return (
    <section
      className="goal-tray"
      data-testid="goal-tray"
      data-goal-status={g?.status}
      aria-label={t('goal.title')}
    >
      <div className="goal-bar">
        <button
          type="button"
          aria-expanded={v.expanded}
          onClick={() => {
            v.setExpanded(!v.expanded);
          }}
        >
          {g?.status === 'completed' ? <CheckGlyph /> : <GoalIcon />}
          <strong>
            {!v.draft && g?.status === 'active' && g.phase !== 'executing'
              ? t(`goal.phase.${g.phase}`)
              : t(`goal.status.${v.draft ? 'draft' : (g?.status ?? 'draft')}`)}
          </strong>
          <span className="goal-summary">{v.draft?.objective ?? g?.contract.objective}</span>
        </button>
        {g ? (
          <small>
            {format.number(g.findings.filter((f) => f.applicableRevision === g.revision).length)}/
            {format.number(g.contract.criteria.length)}
          </small>
        ) : null}
        {g ? <GoalElapsed g={g} /> : null}
        {active || resumable ? (
          <button
            disabled={v.busy}
            type="button"
            aria-label={t(active ? 'goal.pause' : 'goal.resume')}
            onClick={() => void v.change(active ? 'pause' : 'resume')}
          >
            {active ? <PauseGlyph /> : <span aria-hidden="true">▷</span>}
          </button>
        ) : null}
        <button
          type="button"
          aria-expanded={v.expanded}
          aria-label={t('goal.details')}
          onClick={() => {
            v.setExpanded(!v.expanded);
          }}
        >
          <CaretDownGlyph />
        </button>
      </div>
      {!v.expanded &&
      g &&
      ['blocked', 'budgetLimited', 'awaitingApproval', 'awaitingUserInput', 'interrupted'].includes(
        g.status,
      ) ? (
        <small className="goal-reason">
          {key ? t(`goal.reason.${key}`) : t('goal.reason.interrupted')}
        </small>
      ) : null}
      {v.expanded ? (
        <div className="goal-details">
          {v.issue ? <p role="alert">{v.issue}</p> : null}
          {v.draft ? (
            <GoalContractEditor v={v} d={v.draft} />
          ) : g ? (
            <>
              <p>{g.contract.objective}</p>
              {g.revision > 1 ? (
                <details>
                  <summary>{t('goal.original')}</summary>
                  <p>{g.originalObjective}</p>
                </details>
              ) : null}
              {g.contract.constraints ? <small>{g.contract.constraints}</small> : null}
              <div className="goal-stats">
                <span>
                  {t('goal.verified', {
                    count: g.findings.filter((f) => f.applicableRevision === g.revision).length,
                    total: g.contract.criteria.length,
                  })}
                </span>
                <span>{t('goal.turns', { count: g.turns, total: g.contract.budget.turns })}</span>
                <span>
                  {t('goal.tokens', { count: g.tokens, total: g.contract.budget.tokens })}
                </span>
              </div>
              <progress
                aria-label={t('goal.budget.tokens')}
                value={g.tokens + (g.unconfirmedTokens ?? 0) + g.reservedTokens}
                max={g.contract.budget.tokens}
              />
              {g.requests > 0 ? <GoalSpend g={g} /> : null}
              {(g.mediaReservedCredits ?? 0) > 0 ? (
                <small>{t('goal.mediaReserved', { credits: g.mediaReservedCredits ?? 0 })}</small>
              ) : null}
              <p>{key ? t(`goal.reason.${key}`) : t('goal.reason.interrupted')}</p>
              <ul>
                {g.contract.criteria.map((c) => {
                  const fact = g.findings.find(
                    (f) => f.criterionId === c.id && f.applicableRevision === g.revision,
                  );
                  return (
                    <li key={c.id}>
                      <div>
                        {fact ? <CheckGlyph /> : <GoalIcon />}
                        <span>{c.text}</span>
                        {fact ? (
                          <button
                            aria-expanded={show === c.id}
                            onClick={() => {
                              setShow(show === c.id ? null : c.id);
                            }}
                          >
                            {t('goal.evidence')}
                          </button>
                        ) : c.method === 'human' && g.status === 'awaitingReview' ? (
                          <button
                            disabled={v.busy}
                            onClick={() => void v.change('review', { criteria: [c.id] })}
                          >
                            {t('goal.confirmCriterion')}
                          </button>
                        ) : null}
                      </div>
                      {fact && show === c.id ? (
                        <p>
                          {t('goal.proof', {
                            method: t(`goal.method.${c.method}`),
                            revision: fact.acquiredRevision,
                            current: fact.applicableRevision,
                            when: format.dateTime(fact.at),
                          })}
                          <br />
                          {fact.summary}{' '}
                          {fact.source === 'human'
                            ? null
                            : fact.evidenceIds.map((ref) => {
                                const receipt = v.transcript
                                  .verificationRows()
                                  .find((r) => r.fact.attemptId === ref);
                                return receipt ? (
                                  <button
                                    key={ref}
                                    onClick={() => {
                                      v.reveal(ref);
                                    }}
                                  >
                                    {t('goal.source', { platform: receipt.fact.platform })}
                                  </button>
                                ) : (
                                  <code key={ref}>{ref}</code>
                                );
                              })}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {g.reportedDetail ? <p>{t('goal.report', { detail: g.reportedDetail })}</p> : null}
              {g.lastAudit ? (
                <details>
                  <summary>{t('goal.lastAudit')}</summary>
                  <small>{g.lastAudit.model}</small>
                  <ul>
                    {g.lastAudit.results.map((r) => (
                      <li key={r.criterionId}>{r.reason}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
              {g.unconfirmedTokens ? (
                <small>{t('goal.unconfirmed', { count: g.unconfirmedTokens })}</small>
              ) : null}
              {g.reservedTokens > 0 && !active ? (
                <div>
                  {t('goal.uncertain', { count: g.reservedTokens })}
                  <button
                    onClick={() => {
                      if (ack) {
                        void v.change('acknowledgeUsage');
                        setAck(false);
                      } else setAck(true);
                    }}
                  >
                    {t(ack ? 'goal.confirmAccounting' : 'goal.reviewAccounting')}
                  </button>
                </div>
              ) : null}
              <Proposal v={v} g={g} />
              <GoalHistory g={g} id={v.id} />
              {v.confirm ? (
                <div className="goal-actions">
                  <span>{t('goal.keepHistory')}</span>
                  <button
                    onClick={() => {
                      v.setConfirm(null);
                    }}
                  >
                    {t('dialog.cancel')}
                  </button>
                  <button
                    disabled={v.busy}
                    onClick={() => {
                      if (v.confirm) void v.change(v.confirm);
                    }}
                  >
                    {t(v.confirm === 'clear' ? 'goal.clear' : 'goal.cancel')}
                  </button>
                </div>
              ) : (
                <div className="goal-actions">
                  {g.status === 'draft' ? (
                    <button
                      className="button button-primary"
                      disabled={v.busy}
                      onClick={() => void v.change('start')}
                    >
                      {t('goal.start')}
                    </button>
                  ) : null}
                  {g.status !== 'cancelled' ? (
                    <button
                      onClick={() => {
                        v.command('edit');
                      }}
                    >
                      {t('goal.edit')}
                    </button>
                  ) : null}
                  {g.status !== 'cancelled' && g.status !== 'completed' ? (
                    <button
                      onClick={() => {
                        v.setConfirm('cancel');
                      }}
                    >
                      {t('goal.cancel')}
                    </button>
                  ) : null}
                  <button
                    onClick={() => {
                      v.setConfirm('clear');
                    }}
                  >
                    {t('goal.clear')}
                  </button>
                </div>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
