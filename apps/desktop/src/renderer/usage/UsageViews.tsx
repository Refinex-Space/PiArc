// The pieces the rail card and the settings page share (T41): a cost (estimate, unknown, or
// partial), the token breakdown, and labels for subagents and auxiliary calls.
import type { ModelUsage, UsageTokens } from '@piarc/protocol';

import type { MessageId } from '../../shared/i18n/index.js';
import { useApp } from '../app/app-context.js';
import { formatCost, totalTokens } from './usage.js';
import { Breakdown } from './Breakdown.js';

type Translate = (id: MessageId, values?: Record<string, string | number>) => string;

const PURPOSES: Readonly<Record<string, MessageId>> = {
  webFetch: 'usage.purpose.webFetch',
  webSearch: 'usage.purpose.webSearch',
  hookPrompt: 'usage.purpose.hookPrompt',
  autoReview: 'usage.purpose.autoReview',
  vision: 'usage.purpose.vision',
  commitMessage: 'usage.purpose.commitMessage',
  promptPrediction: 'usage.purpose.promptPrediction',
  sessionTitle: 'usage.purpose.sessionTitle',
  prDescription: 'usage.purpose.prDescription',
  review: 'usage.purpose.review',
  sideChat: 'sideChat.title',
  cache_warm: 'usage.purpose.cacheWarm',
};

/** What an auxiliary call was for. */
export function purposeLabel(t: Translate, purpose: string): string {
  const id = PURPOSES[purpose];
  return id === undefined ? purpose : t(id);
}

/** A cost: the estimate, "unknown" without a price, a note when some models have none. */
export function Cost({
  cost,
  partial = false,
  testId,
  bare = false,
}: {
  readonly cost: number | null | undefined;
  readonly partial?: boolean | undefined;
  readonly testId?: string;
  /** Only the amount: a table's header says it is an estimate. */
  readonly bare?: boolean;
}) {
  const { t, locale } = useApp();
  if (cost == null) {
    return (
      <span className="usage-cost is-unknown" data-testid={testId} data-cost="unknown">
        {t('usage.costUnknown')}
      </span>
    );
  }
  const text = formatCost(cost, locale);
  return (
    <span
      className="usage-cost"
      data-testid={testId}
      data-cost={String(cost)}
      title={bare && partial ? t('usage.costPartial', { cost: text }) : undefined}
    >
      {bare ? text : t(partial ? 'usage.costPartial' : 'usage.cost', { cost: text })}
    </span>
  );
}

const RATES = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const RATE_COLORS = { input: 'indigo', output: 'violet', cacheRead: 'mint', cacheWrite: 'amber' };
const MODEL_COLORS = [
  'violet',
  'indigo',
  'amber',
  'mint',
  'rose',
  'green',
  'red',
  'slate',
] as const;

/** Reasoning is a reported subset of output, so it shares the output segment. */
export function TokenList({ tokens }: { readonly tokens: UsageTokens }) {
  const { t, format } = useApp();
  const rows = RATES.map((rate) => ({
    id: rate,
    label: t(`usage.tokens.${rate}`),
    color: `var(--piarc-chart-${RATE_COLORS[rate]})`,
    amount: tokens[rate],
    value: format.number(tokens[rate]),
    ...(rate === 'output' && tokens.reasoning > 0
      ? { note: t('usage.includesReasoning', { count: tokens.reasoning }) }
      : {}),
  }));
  return (
    <Breakdown
      rows={rows}
      total={totalTokens(tokens)}
      label={t('usage.breakdown')}
      testId="usage-tokens"
    />
  );
}

/** Core prices each request before aggregating. Keep unpriced models in the legend. */
export function ModelCosts({
  models,
  cost,
  detailed = false,
}: {
  readonly models: readonly ModelUsage[];
  readonly cost: number | null | undefined;
  readonly detailed?: boolean;
}) {
  const { t } = useApp();
  const rows = models.map((model, index) => ({
    id: `${model.provider}/${model.model}`,
    label: model.model,
    tooltip: `${model.provider}/${model.model}`,
    color: `var(--piarc-chart-${MODEL_COLORS[index % MODEL_COLORS.length] ?? MODEL_COLORS[0]})`,
    amount: model.cost ?? null,
    value: <Cost cost={model.cost} bare />,
    ...(detailed ? { note: t('usage.tokenCount', { count: totalTokens(model.tokens) }) } : {}),
  }));
  return (
    <Breakdown
      rows={rows}
      total={cost ?? 0}
      label={t('usage.costByModel')}
      testId="usage-card-models"
    />
  );
}
