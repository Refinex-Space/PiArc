// The context usage of a session (T27, architecture section 8.2): the ring in the environment
// bar (a hint at 75 %, a warning at 90 %) and the rail's context card with the percentage and
// the breakdown by category; the card's heading has an icon that compacts like `/compact`
// without a focus (always shown from 75 %).
import { useCallback, useSyncExternalStore } from 'react';
import type { ContextUsage } from '@piarc/protocol';

import { useApp, useT } from '../app/app-context.js';
import { IconButton } from '../app/IconButton.js';
import { CATEGORY_ORDER, levelOf, percentOf } from '../store/context-usage.js';
import { useContextUsage, useTurnInfo } from '../store/hooks.js';
import { CompactIcon, SpinnerGlyph } from './icons.js';
import { showPanel } from './registry.js';
import { reason } from './errors.js';

/** Ring geometry (SVG user units). */
const SIZE = 14;
const STROKE = 2;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

function Ring({ percent }: { readonly percent: number }) {
  return (
    <svg
      className="usage-ring-svg"
      width={SIZE}
      height={SIZE}
      viewBox={`0 0 ${String(SIZE)} ${String(SIZE)}`}
      aria-hidden="true"
    >
      <circle
        className="usage-ring-track"
        cx={SIZE / 2}
        cy={SIZE / 2}
        r={RADIUS}
        strokeWidth={STROKE}
      />
      <circle
        className="usage-ring-value"
        cx={SIZE / 2}
        cy={SIZE / 2}
        r={RADIUS}
        strokeWidth={STROKE}
        strokeDasharray={CIRCUMFERENCE}
        strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)}
        transform={`rotate(-90 ${String(SIZE / 2)} ${String(SIZE / 2)})`}
      />
    </svg>
  );
}

/** The environment bar's ring; it opens the context card. */
export function UsageRing({ sessionId }: { readonly sessionId: string }) {
  const { t, format } = useApp();
  const usage = useContextUsage(sessionId);
  const percent = usage === undefined ? undefined : percentOf(usage);
  const level = levelOf(percent);
  const label =
    percent === undefined
      ? t('context.ring.unknown')
      : level === 'normal'
        ? t('context.ring', { percent })
        : t(level === 'warning' ? 'context.ring.warning' : 'context.ring.critical', { percent });
  const compact = { notation: 'compact', maximumSignificantDigits: 3 } as const;
  const summary =
    usage && percent !== undefined
      ? [
          t('context.ring.share', { used: percent, remaining: 100 - percent }),
          t('context.ring.tokens', {
            used: format.number(usage.tokens, compact),
            total: format.number(usage.contextWindow, compact),
          }),
        ].join('\n')
      : t('context.ring.unknown');
  return (
    <button
      type="button"
      className="usage-ring"
      data-testid="usage-ring"
      data-level={level}
      data-percent={percent ?? ''}
      aria-label={label}
      aria-description={percent === undefined ? undefined : summary}
      data-tooltip-title={t(
        usage?.source === 'estimate' ? 'context.ring.estimatedWindow' : 'context.ring.window',
      )}
      data-tooltip={summary}
      onClick={() => {
        showPanel('context');
      }}
    >
      <Ring percent={percent ?? 0} />
      <span className="usage-ring-text">{percent === undefined ? '–' : `${String(percent)}%`}</span>
    </button>
  );
}

function AutoCompactLine({ usage }: { readonly usage: ContextUsage }) {
  const t = useT();
  if (usage.autoCompact === 'stopped') {
    return (
      <p className="context-auto is-stopped" data-testid="context-auto">
        {t('context.autoStopped', { reason: usage.autoCompactStopped ?? 'failed' })}
      </p>
    );
  }
  if (usage.autoCompact === 'off') {
    return (
      <p className="context-auto muted" data-testid="context-auto">
        {t('context.autoOff')}
      </p>
    );
  }
  return (
    <p className="context-auto muted" data-testid="context-auto">
      {t('context.threshold', { threshold: usage.autoCompactThreshold })}
    </p>
  );
}

/** Why the last compaction from the card's heading failed, per session: the heading's icon
 * sets it, the card's body shows it. */
const failures = new Map<string, string>();
const failureListeners = new Set<() => void>();

function setFailure(sessionId: string, failure: string | undefined): void {
  if (failure === undefined) failures.delete(sessionId);
  else failures.set(sessionId, failure);
  for (const listener of [...failureListeners]) listener();
}

function useFailure(sessionId: string): string | undefined {
  const subscribe = useCallback((listener: () => void) => {
    failureListeners.add(listener);
    return () => {
      failureListeners.delete(listener);
    };
  }, []);
  return useSyncExternalStore(
    subscribe,
    useCallback(() => failures.get(sessionId), [sessionId]),
  );
}

/** The context card heading's action: compacts the conversation now. */
export function CompactAction({ sessionId }: { readonly sessionId: string }) {
  const t = useT();
  const usage = useContextUsage(sessionId);
  const turn = useTurnInfo(sessionId);
  const level = levelOf(usage === undefined ? undefined : percentOf(usage));
  return (
    <IconButton
      size="xs"
      label={turn.compacting ? t('context.compacting') : t('context.compact')}
      data-testid="context-compact"
      data-attention={level === 'normal' ? undefined : level}
      aria-busy={turn.compacting || undefined}
      disabled={turn.running || usage === undefined}
      onClick={() => {
        setFailure(sessionId, undefined);
        window.piarc.compact(sessionId).catch((error: unknown) => {
          setFailure(sessionId, reason(error));
        });
      }}
    >
      {turn.compacting ? <SpinnerGlyph size={12} /> : <CompactIcon size={12} />}
    </IconButton>
  );
}

/** The rail's context card. */
export function ContextPanel({ sessionId }: { readonly sessionId: string }) {
  const { t, format } = useApp();
  const usage = useContextUsage(sessionId);
  const failure = useFailure(sessionId);
  const percent = usage === undefined ? undefined : percentOf(usage);
  const categories = usage
    ? CATEGORY_ORDER.filter((category) => usage.categories[category] > 0).sort(
        (left, right) => usage.categories[right] - usage.categories[left],
      )
    : [];
  const free = usage ? Math.max(0, usage.contextWindow - usage.tokens) : 0;
  const shareOf = (tokens: number, capacity: number) => {
    const share = tokens / capacity;
    return format.number(
      share,
      share > 0 && share < 0.001
        ? { style: 'percent', maximumSignificantDigits: 2 }
        : { style: 'percent', maximumFractionDigits: 1 },
    );
  };
  return (
    <div className="context-panel" data-testid="context-panel" data-level={levelOf(percent)}>
      {usage === undefined || percent === undefined ? (
        <p className="muted">{t('context.empty')}</p>
      ) : (
        <>
          <div className="context-summary">
            <strong data-testid="context-percent">{t('context.percent', { percent })}</strong>
            <span
              className="context-window"
              aria-hidden="true"
              title={t('context.tokens', { tokens: usage.tokens, window: usage.contextWindow })}
            >
              {format.number(usage.tokens, { notation: 'compact' })} /{' '}
              {format.number(usage.contextWindow, { notation: 'compact' })}
            </span>
          </div>
          <div className="context-meter" aria-hidden="true">
            {categories.map((category) => (
              <span
                key={category}
                className={`context-swatch swatch-${category}`}
                style={{
                  inlineSize:
                    String((100 * usage.categories[category]) / usage.contextWindow) + '%',
                }}
              />
            ))}
          </div>
          <span className="visually-hidden">
            {t('context.tokens', { tokens: usage.tokens, window: usage.contextWindow })}
          </span>
          <ul className="context-categories" data-testid="context-categories">
            {categories.map((category) => {
              const tokens = usage.categories[category];
              return (
                <li key={category} className="context-category" data-category={category}>
                  <span className={`context-swatch swatch-${category}`} aria-hidden="true" />
                  <span className="context-category-name">{t(`context.category.${category}`)}</span>
                  <span className="context-category-tokens">{format.number(tokens)}</span>
                  <span className="context-share">{shareOf(tokens, usage.contextWindow)}</span>
                </li>
              );
            })}
            <li className="context-category" data-category="free">
              <span className="context-swatch swatch-free" aria-hidden="true" />
              <span className="context-category-name">{t('context.free')}</span>
              <span className="context-category-tokens">{format.number(free)}</span>
              <span className="context-share">{shareOf(free, usage.contextWindow)}</span>
            </li>
          </ul>
          <div className="context-meta">
            <span>
              {t(
                usage.source === 'provider' ? 'context.source.provider' : 'context.source.estimate',
              )}
            </span>
            <AutoCompactLine usage={usage} />
          </div>
          {usage.serverFallback === true && <p role="status">{t('context.serverFallback')}</p>}
        </>
      )}
      {failure === undefined ? null : (
        <p className="context-error" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}
