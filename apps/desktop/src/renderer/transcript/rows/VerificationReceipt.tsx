import type { Item } from '@piarc/protocol';

import { useApp, useT } from '../../app/app-context.js';
import type { MessageId } from '../../../shared/i18n/index.js';
import { useRowCommitted } from './list-actions.js';
import type { TranscriptRow, VerificationReceipt as Receipt } from '../../store/transcript.js';
import type { Verification } from '../../store/verification.js';
import { useTranscriptRows, useTranscriptView } from '../services.js';
import { useDetail } from '../detail.js';
import { activityTarget } from './summary.js';
import { ChevronRightIcon } from '../../shell/icons.js';
import { revealBidi } from '../reveal.js';

type ToolRow = Extract<TranscriptRow, { kind: 'item' }>;
type BrowserItem = Extract<Item, { type: 'browser' }>;

export function verificationHeadline(fact: Verification): MessageId {
  switch (fact.status) {
    case 'running':
      return fact.taskId ? 'verification.backgroundRunning' : 'verification.running';
    case 'succeeded':
      if (fact.kind === 'browser') return 'verification.browserPassed';
      if (fact.kind === 'preparation') return 'verification.preparationSucceeded';
      if (fact.testStatus === 'passed' && fact.tests) {
        return fact.tests.skipped > 0 ? 'verification.testsPartial' : 'verification.testsPassed';
      }
      return fact.testStatus === 'noCases'
        ? 'verification.noCases'
        : 'verification.commandSucceeded';
    case 'failed':
      if (fact.kind === 'browser') return 'verification.browserFailed';
      if (fact.kind === 'preparation') return 'verification.preparationFailed';
      return fact.testStatus === 'failed'
        ? 'verification.testsFailed'
        : 'verification.commandFailed';
    case 'notRun':
      return fact.kind === 'browser' ? 'verification.browserNotRun' : 'verification.notRun';
    default:
      return `verification.${fact.status}`;
  }
}

function Cases({ fact }: { readonly fact: Verification }) {
  const t = useT();
  const counts = fact.tests;
  if (!counts) {
    if (fact.kind === 'command' && fact.status !== 'running')
      return <p>{t('verification.testsNotRecorded')}</p>;
    return null;
  }
  return (
    <p>
      {t('verification.cases', { ...counts })}
      {' · '}
      {t('verification.node', { version: counts.version })}
    </p>
  );
}

function caseSummary(fact: Verification, t: ReturnType<typeof useT>): string {
  const counts = fact.tests;
  if (!counts) return '';
  return [
    counts.passed > 0 ? t('verification.passedCount', { count: counts.passed }) : '',
    counts.failed > 0 ? t('verification.failedCount', { count: counts.failed }) : '',
    counts.skipped > 0 ? t('verification.skippedCount', { count: counts.skipped }) : '',
    counts.cancelled > 0 ? t('verification.cancelledCount', { count: counts.cancelled }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function BrowserObservations({
  fact,
  item,
}: {
  readonly fact: Verification;
  readonly item: BrowserItem;
}) {
  const { t, format } = useApp();
  if (!fact.checks.length) return null;
  return (
    <ul>
      {fact.checks.map((check) => {
        const observed = item.checks?.[check.index];
        if (!observed) return null;
        return (
          <li key={check.index}>
            <strong>{t(check.passed ? 'browser.verify.passed' : 'browser.verify.failed')}</strong>{' '}
            <code>{revealBidi(observed.selector)}</code>
            <div>
              {t('browser.verify.context', {
                origin: revealBidi(observed.origin),
                width: check.width,
                errors: observed.consoleErrors,
              })}
              {check.sampledAt === undefined ? '' : ` · ${format.dateTime(check.sampledAt)}`}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function sourceLabel(item: Item): string | undefined {
  if (item.type === 'commandExecution') return item.command;
  if (item.type === 'browser') return item.description ?? undefined;
  return undefined;
}

/** A routine foreground command can share the record count throughout its run. Checks and exceptions stay visible. */
function routineCommand({ fact, unavailable }: Receipt): boolean {
  return (
    fact.kind === 'command' &&
    (fact.status === 'succeeded' || (fact.status === 'running' && !fact.inputPaths.length)) &&
    !fact.taskId &&
    !fact.tests &&
    !fact.testStatus &&
    !fact.waitingForUser &&
    !unavailable &&
    (fact.applicability === 'inputsMatch' ||
      fact.applicability === 'scopeUnknown' ||
      fact.applicability === 'observationOnly')
  );
}

export function VerificationReceipt({
  receipt,
  item,
  revealSource,
  inline = false,
}: {
  readonly receipt: Receipt;
  readonly item: Item;
  readonly inline?: boolean;
  readonly revealSource?: (() => void) | undefined;
}) {
  const { t, format } = useApp();
  const { actions } = useTranscriptView();
  useRowCommitted();
  const { fact, page } = receipt;
  const scope = receipt.unavailable ? 'scopeUnknown' : fact.applicability;
  const compact = useDetail() === 'normal';
  const action = compact && inline && routineCommand(receipt);
  const label =
    compact && item.type === 'commandExecution' ? activityTarget(item, true) : sourceLabel(item);
  const firstLine = label?.split('\n', 1)[0];
  const passed = fact.checks.filter((check) => check.passed).length;
  const caseText = caseSummary(fact, t);
  const refresh =
    fact.kind === 'command' && fact.inputPaths.length > 0 ? actions.refreshVerification : undefined;
  const scopeWarning =
    scope === 'stale' ||
    scope === 'changedDuringRun' ||
    scope === 'notApplicable' ||
    (scope === 'scopeUnknown' && (receipt.unavailable === true || fact.tests !== undefined));
  const outcome = t(verificationHeadline(fact));
  return (
    <details
      className={action ? 'verification-receipt activity-records' : 'verification-receipt'}
      data-compact-receipt={compact || undefined}
      data-testid="verification-receipt"
      data-kind={fact.kind}
      data-status={fact.status}
      data-applicability={scope}
      data-attempt-id={fact.attemptId}
      data-verification-call={fact.toolCallId}
      onToggle={(event) => {
        if (event.currentTarget.open) refresh?.(page);
      }}
    >
      <summary>
        {action ? (
          <>
            {t('verification.record')} <ChevronRightIcon size={12} />
          </>
        ) : (
          <strong>{scopeWarning ? t(`verification.current.${scope}`) : outcome}</strong>
        )}
        {scopeWarning && <> · {t('verification.previous', { outcome })}</>}
        {passed > 0 || fact.checks.length > 0 ? (
          <> · {t('verification.assertions', { passed, failed: fact.checks.length - passed })}</>
        ) : null}
        {caseText !== '' && <> · {caseText}</>}
        {!action && firstLine && (
          <code>
            {revealBidi(firstLine)}
            {label !== firstLine ? ' …' : ''}
          </code>
        )}
      </summary>
      <div className="verification-details">
        {action && <strong>{outcome}</strong>}
        <p>{t(`verification.scope.${scope}`)}</p>
        {item.type === 'commandExecution' && (
          <p>
            <code>{revealBidi(item.command)}</code>
          </p>
        )}
        <dl>
          <dt>{t('verification.source')}</dt>
          <dd>{t(`verification.source.${fact.kind}`)}</dd>
          <dt>{t('verification.started')}</dt>
          <dd>{format.dateTime(fact.startedAt)}</dd>
          {fact.endedAt !== undefined && (
            <>
              <dt>{t('verification.ended')}</dt>
              <dd>{format.dateTime(fact.endedAt)}</dd>
            </>
          )}
          <dt>{t('verification.platform')}</dt>
          <dd>{revealBidi(fact.platform)}</dd>
          {fact.cwd !== undefined && (
            <>
              <dt>{t('verification.directory')}</dt>
              <dd>
                <code>{revealBidi(fact.cwd)}</code>
              </dd>
            </>
          )}
          {fact.exitCode !== undefined && (
            <>
              <dt>{t('verification.result')}</dt>
              <dd>{t('transcript.bash.exit', { code: fact.exitCode })}</dd>
            </>
          )}
          {fact.signal !== undefined && (
            <>
              <dt>{t('verification.signal')}</dt>
              <dd>{format.number(fact.signal)}</dd>
            </>
          )}
        </dl>
        {fact.inputPaths.length > 0 && (
          <>
            <p>{t('verification.inputs')}</p>
            <ul>
              {fact.inputPaths.map((path) => (
                <li key={path}>
                  <code>{revealBidi(path)}</code>
                </li>
              ))}
            </ul>
          </>
        )}
        <Cases fact={fact} />
        {fact.waitingForUser && <p>{t('browser.verify.waiting')}</p>}
        {fact.kind === 'browser' && item.type === 'browser' && (
          <BrowserObservations fact={fact} item={item} />
        )}
        {revealSource && (
          <button
            type="button"
            className="button"
            data-testid="verification-source"
            onClick={revealSource}
          >
            {t('verification.openSource')}
          </button>
        )}
      </div>
    </details>
  );
}

/** Folded work keeps its receipts discoverable without opening tool output. */
export function FoldedVerification({
  ids,
  onSource,
}: {
  readonly ids: readonly string[];
  readonly onSource?: ((id: string) => void) | undefined;
}) {
  const t = useT();
  const rows = useTranscriptRows(ids);
  const tools = rows.filter((row): row is ToolRow => row?.kind === 'item');
  const compact = useDetail() === 'normal';
  const receipts = tools.flatMap(({ id, item, receipt }) =>
    receipt ? [{ id, item, receipt }] : [],
  );
  const routine = compact ? receipts.filter((row) => routineCommand(row.receipt)) : [];
  const visible = compact ? receipts.filter((row) => !routineCommand(row.receipt)) : receipts;
  const record = ({ id, item, receipt }: (typeof receipts)[number]) => (
    <VerificationReceipt
      key={receipt.fact.attemptId}
      item={item}
      receipt={receipt}
      revealSource={
        onSource
          ? () => {
              onSource(id);
            }
          : undefined
      }
    />
  );
  return (
    <>
      {routine.length > 0 && (
        <details className="activity-records" data-testid="activity-records">
          <summary>
            {t('verification.records', { count: routine.length })} <ChevronRightIcon size={12} />
          </summary>
          <div className="activity-record-list">{routine.map(record)}</div>
        </details>
      )}
      {visible.map(record)}
      {receipts.length === 0 &&
        (tools.some(
          ({ item, historical }) =>
            historical && (item.type === 'commandExecution' || item.type === 'browser'),
        ) ? (
          <p className="verification-empty">{t('verification.notRecorded')}</p>
        ) : null)}
    </>
  );
}
