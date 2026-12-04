// Rows about the turn rather than its content (architecture sections 7.5, 8.2, 8.5): the
// compaction notice, the error card (Core's kind of failure, a retry when Core says it may help),
// the "outcome unknown" card after an Agent Host restart, and the working row (current tool,
// elapsed time, tokens, retry n / max, compaction).
import { useId } from 'react';
import type { Item, TurnErrorKind } from '@piarc/protocol';

import { useApp, useT } from '../../app/app-context.js';
import type { MessageId } from '../../../shared/i18n/index.js';
import type { RetryObservation, TranscriptRow, TurnInfo } from '../../store/transcript.js';
import { useExpanded, useShownRowIds, useTranscriptView, useTurn } from '../services.js';
import { isApprovalRow } from '../../store/transcript.js';
import { ActivityMark, type Activity } from './ActivityMark.js';
import { Segments } from './parts.js';
import { useElapsedText, useNow } from './common.js';
import { useDetail } from '../detail.js';
import { activityTarget } from './summary.js';
import { InfoGlyph, StepCaret, WarningGlyph } from '../../shell/icons.js';

type CompactionItem = Extract<Item, { type: 'contextCompaction' }>;
type ReminderItem = Extract<Item, { type: 'reminder' }>;

/** A system reminder the model received (T27), shown in the detailed view only (T29); a
 * Monitor's output (T32) shows in every view as a Monitor event. Its text is the model's input,
 * shown as text. */
export function ReminderRow({ id, item }: { readonly id: string; readonly item: ReminderItem }) {
  const t = useT();
  const kinds = [...new Set(item.reminders.map((r) => t(`transcript.reminder.${r.type}`)))];
  const monitor = item.reminders.every((r) => r.type === 'monitorOutput');
  return (
    <div
      className={monitor ? 'row row-reminder row-monitor' : 'row row-reminder'}
      data-testid={monitor ? 'monitor-row' : 'reminder-row'}
      data-row-id={id}
      role="note"
    >
      <div className="row-reminder-body">
        <div className="row-reminder-head">
          {monitor
            ? t('transcript.monitor.title')
            : t('transcript.reminder.title', {
                kinds: kinds.join(t('transcript.reminder.separator')),
              })}
        </div>
        <div className="row-reminder-text">{item.text}</div>
      </div>
    </div>
  );
}

export function CompactionRow({
  id,
  item,
}: {
  readonly id: string;
  readonly item: CompactionItem;
}) {
  const t = useT();
  let text: string;
  if (item.status === 'inProgress') {
    text = t('transcript.compaction.running');
  } else if (item.status === 'failed') {
    text = t('transcript.compaction.failed', { message: item.errorMessage ?? '' });
  } else if (item.status === 'interrupted') {
    text = t('transcript.compaction.interrupted');
  } else if (item.reason === 'rewind') {
    // T28's "summarize from here": the rest of the branch is a summary.
    text = t('transcript.compaction.summary');
  } else if (
    item.tokensBefore !== undefined &&
    item.tokensBefore !== null &&
    item.tokensAfter !== undefined &&
    item.tokensAfter !== null
  ) {
    text = t('transcript.compaction.done', {
      reason: item.reason ?? 'other',
      before: item.tokensBefore,
      after: item.tokensAfter,
    });
  } else {
    text = t('transcript.compaction.doneShort');
  }
  return (
    <div
      className={`row row-compaction is-${item.status}`}
      data-testid="compaction-row"
      data-row-id={id}
      data-status={item.status}
      role="status"
    >
      <span className={`row-compaction-text${item.status === 'inProgress' ? ' shimmer' : ''}`}>
        {text}
        {item.autoCompactStopped == null ? null : (
          <span className="row-compaction-stopped" data-testid="compaction-stopped">
            {t('transcript.compaction.stopped', { reason: item.autoCompactStopped })}
          </span>
        )}
      </span>
    </div>
  );
}

export const ERROR_TITLE: Record<TurnErrorKind, MessageId> = {
  goalStopped: 'transcript.error.goalStopped',
  quota: 'transcript.error.quota',
  auth: 'transcript.error.auth',
  rateLimit: 'transcript.error.rateLimit',
  provider: 'transcript.error.provider',
  network: 'transcript.error.network',
  contextOverflow: 'transcript.error.contextOverflow',
  invalidRequest: 'transcript.error.invalidRequest',
  internal: 'transcript.error.internal',
};

const ERROR_HINT: Record<TurnErrorKind, MessageId> = {
  goalStopped: 'transcript.error.goalStopped.hint',
  quota: 'transcript.error.quota.hint',
  auth: 'transcript.error.auth.hint',
  rateLimit: 'transcript.error.rateLimit.hint',
  provider: 'transcript.error.provider.hint',
  network: 'transcript.error.network.hint',
  contextOverflow: 'transcript.error.contextOverflow.hint',
  invalidRequest: 'transcript.error.invalidRequest.hint',
  internal: 'transcript.error.internal.hint',
};

function RetryLog({ events }: { readonly events: readonly RetryObservation[] }) {
  const { t, format } = useApp();
  return (
    <ol className="provider-retry-log">
      {events.map((event, index) => (
        <li key={index}>
          <span>{t('transcript.working.retry', { attempt: event.attempt, max: event.max })}</span>
          {event.at === undefined ? null : <time>{format.dateTime(event.at)}</time>}
        </li>
      ))}
    </ol>
  );
}

export function ErrorCard({ row }: { readonly row: Extract<TranscriptRow, { kind: 'error' }> }) {
  const t = useT();
  const { actions } = useTranscriptView();
  const [details, setDetails] = useExpanded(row.id, false);
  const detailId = useId();
  return (
    <div
      className="row row-error"
      data-testid="error-card"
      data-row-id={row.id}
      data-kind={row.errorKind}
      data-retryable={row.retryable}
      role="alert"
    >
      <div className="provider-state">
        <div className="provider-state-head">
          <span className="provider-state-icon">
            <WarningGlyph />
          </span>
          <div className="provider-state-copy">
            <strong data-testid="error-title">{t(ERROR_TITLE[row.errorKind])}</strong>
            <p>{t(ERROR_HINT[row.errorKind])}</p>
          </div>
          <div className="provider-state-controls">
            {row.errorKind === 'quota' || row.errorKind === 'auth' ? (
              <button
                className="provider-state-action"
                data-testid="provider-settings"
                type="button"
                onClick={() => {
                  void window.piarc.openSettings('providers').catch((error: unknown) => {
                    console.error('[provider settings]', error);
                  });
                }}
              >
                {t('transcript.error.settings')}
              </button>
            ) : null}
            {row.retryable ? (
              <button
                type="button"
                className="provider-state-action"
                data-testid="error-retry"
                onClick={() => {
                  actions.retry(row.turnId);
                }}
              >
                {t('transcript.error.retry')}
              </button>
            ) : null}
            {row.message || row.retries?.length ? (
              <button
                className="provider-state-toggle"
                type="button"
                aria-label={t('transcript.error.details')}
                aria-expanded={details}
                aria-controls={details ? detailId : undefined}
                onClick={() => {
                  setDetails(!details);
                }}
              >
                <StepCaret />
              </button>
            ) : null}
          </div>
        </div>
        {details ? (
          <div id={detailId} className="provider-state-details">
            {row.retries ? <RetryLog events={row.retries} /> : null}
            {row.message ? <pre data-testid="error-details">{row.message}</pre> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function UncertainCard({
  row,
}: {
  readonly row: Extract<TranscriptRow, { kind: 'uncertain' }>;
}) {
  const t = useT();
  const { actions } = useTranscriptView();
  return (
    <div
      className="row row-error is-uncertain"
      data-testid="uncertain-card"
      data-row-id={row.id}
      role="alert"
    >
      <div className="row-error-box">
        <div className="row-error-head">
          <InfoGlyph />
          <span className="row-error-title">{t('transcript.uncertain')}</span>
        </div>
        <div className="row-error-body">
          <div className="row-error-hint">{t('transcript.uncertain.hint')}</div>
          <div className="row-error-actions">
            <button
              type="button"
              className="button button-primary"
              data-testid="uncertain-retry"
              onClick={() => {
                actions.retry(row.turnId);
              }}
            >
              {t('transcript.error.retry')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Elapsed time and tokens show once the turn has run this long (ms). */
const WORKING_DETAILS_AFTER_MS = 2_000;

/**
 * While a turn runs: the working mark hung in the gutter, what the turn is doing (the current
 * tool, compaction, or that it waits for the user), and after a moment how long it has run, its
 * tokens and its retries.
 */
export function WorkingRow() {
  const compact = useDetail() === 'normal';
  const t = useT();
  const { transcript } = useTranscriptView();
  const turn: TurnInfo = useTurn();
  const waiting = useShownRowIds().some(isApprovalRow);
  const now = useNow(1000, turn.running);
  const elapsedText = useElapsedText();
  const label = (item: Item): string =>
    t('transcript.working.tool', {
      tool: 'tool' in item ? item.tool : item.type,
      target: activityTarget(item, compact),
    });
  const currentId = turn.openTools.at(-1);
  const current = currentId === undefined ? undefined : transcript.row(currentId);
  const text = waiting
    ? t('transcript.needsInput')
    : turn.compacting
      ? t('transcript.working.compacting')
      : current?.kind === 'item'
        ? label(current.item)
        : t('transcript.working');
  const activity: Activity = waiting ? 'blocked' : current?.kind === 'item' ? 'tool' : 'think';
  const tokens = turn.usage === undefined ? undefined : turn.usage.outputTokens;
  const elapsed = turn.startedAt === undefined ? undefined : now - turn.startedAt;
  const details = elapsed !== undefined && elapsed >= WORKING_DETAILS_AFTER_MS;
  return (
    <div
      className="row row-working"
      data-testid="working-row"
      data-activity={activity}
      aria-live="off"
    >
      <span className="working-mark">
        <ActivityMark activity={activity} />
      </span>
      {/* A new label eases in; the key starts its entrance again. */}
      <span
        key={text}
        className={`working-activity${waiting ? ' status-pill' : ' shimmer'}`}
        data-testid="working-activity"
        data-compacting={turn.compacting}
      >
        {text}
      </span>
      <span className="working-facts">
        <Segments>
          {[
            details ? (
              <span key="elapsed" className="working-elapsed" data-testid="working-elapsed">
                {elapsedText(elapsed)}
              </span>
            ) : null,
            details && tokens !== undefined ? (
              <span key="tokens" className="working-tokens" data-testid="working-tokens">
                {t('transcript.working.tokens', { count: tokens })}
              </span>
            ) : null,
          ]}
        </Segments>
      </span>
      {turn.retry ? (
        <div className="provider-reconnecting">
          <details>
            <summary>
              <span>{t('transcript.connection.retrying')}</span>
              <span data-testid="working-retry">
                {t('transcript.working.retry', {
                  attempt: turn.retry.attempt,
                  max: turn.retry.max,
                })}
              </span>
            </summary>
            <RetryLog events={turn.retries ?? [turn.retry]} />
          </details>
          {turn.retry.at !== undefined &&
          turn.retry.delayMs !== undefined &&
          now < turn.retry.at + turn.retry.delayMs ? (
            <div className="provider-retry-delay">
              <progress
                aria-hidden="true"
                value={Math.max(0, turn.retry.at + turn.retry.delayMs - now)}
                max={turn.retry.delayMs}
              />
              <small>
                {t('transcript.connection.next', {
                  seconds: Math.ceil((turn.retry.at + turn.retry.delayMs - now) / 1000),
                })}
              </small>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
