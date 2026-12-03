import { adoptionDistance } from './prediction-distance.js';
export const predictionCounts = {
  eligible: 0,
  coordinatorRequests: 0,
  requested: 0,
  generated: 0,
  filtered: 0,
  skipped: 0,
  displayed: 0,
  accepted: 0,
  dismissed: 0,
  expired: 0,
  cancelled: 0,
  sent: 0,
  editedBeforeSend: 0,
  abandoned: 0,
  undone: 0,
  redone: 0,
  exact: 0,
  useful: 0,
  estimatedSaved: 0,
  normalizedDistance: 0,
  measuredDistances: 0,
  unavailableDistances: 0,
};
const initial = { ...predictionCounts };
const cohorts = new Map<
  string,
  {
    calls: number;
    localMs: number;
    providerMs: number;
    roundTripMs: number;
    paintMs: number;
    displayed: number;
    accepted: number;
    dismissed: number;
    sent: number;
    useful: number;
    exact: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    unknown: number;
  }
>();
let unknownCosts = 0;
let generation = 0;

export function uncertainPredictionCost() {
  unknownCosts++;
}
export function recordPredictionCost(
  info: unknown,
  latency: number,
  phase: string,
  timing: unknown,
) {
  if (!info || typeof info !== 'object' || !('model' in info)) return;
  const model = info.model;
  if (!model || typeof model !== 'object' || !('provider' in model) || !('id' in model)) return;
  const provider =
    typeof model.provider === 'string' &&
    ['anthropic', 'openai', 'openai-codex', 'google', 'github-copilot', 'ollama'].includes(
      model.provider,
    )
      ? model.provider
      : 'custom';
  const family =
    provider !== 'custom' && typeof model.id === 'string'
      ? /^(?:gpt-[0-9.]+|claude-(?:opus|sonnet|haiku)-[0-9-]+|gemini-[0-9.]+|qwen[0-9.]+)/u.exec(
          model.id,
        )?.[0]
      : undefined;
  const key = [
    provider,
    family ?? 'other',
    phase,
    'next-message-v3',
    'cacheRead' in info && typeof info.cacheRead === 'number' && info.cacheRead > 0
      ? 'cacheRead'
      : 'noReportedRead',
    latency < 800 ? 'under800ms' : latency < 2500 ? 'under2500ms' : 'over2500ms',
  ].join('/');
  const bucket = cohorts.has(key) || cohorts.size < 120 ? key : 'other';
  const row = cohorts.get(bucket) ?? {
    calls: 0,
    localMs: 0,
    providerMs: 0,
    roundTripMs: 0,
    paintMs: 0,
    displayed: 0,
    accepted: 0,
    dismissed: 0,
    sent: 0,
    useful: 0,
    exact: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    unknown: 0,
  };
  row.calls++;
  row.roundTripMs += Math.round(latency);
  if (timing && typeof timing === 'object') {
    if ('localMs' in timing && typeof timing.localMs === 'number') row.localMs += timing.localMs;
    if ('providerMs' in timing && typeof timing.providerMs === 'number')
      row.providerMs += timing.providerMs;
  }
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const n = Object.getOwnPropertyDescriptor(info, field)?.value as unknown;
    if (typeof n === 'number' && Number.isFinite(n)) row[field] += n;
  }
  if ('cost' in info && typeof info.cost === 'number') row.cost += info.cost;
  else row.unknown++;
  cohorts.set(bucket, row);
  return row;
}
export function localPredictionReport() {
  const c = predictionCounts;
  const ratio = (n: number, d: number) => (d ? n / d : null);
  const groups = Object.fromEntries(cohorts);
  const totals = [...cohorts.values()];
  return {
    ...c,
    acceptanceRate: ratio(c.accepted, c.displayed),
    adoptionRate: ratio(c.sent, c.displayed),
    exactAdoptionRate: ratio(c.exact, c.displayed),
    coverage: ratio(c.displayed, c.eligible),
    usefulAdoptionYield: ratio(c.useful, c.eligible),
    costPerUsefulAdoptionUsd:
      unknownCosts || totals.some((b) => b.unknown)
        ? null
        : ratio(
            totals.reduce((sum, b) => sum + b.cost, 0),
            c.useful,
          ),
    meanNormalizedDistance: ratio(c.normalizedDistance, c.measuredDistances),
    unresolvedCosts: unknownCosts,
    groups,
  };
}
export function clearPredictionReport() {
  generation++;
  Object.assign(predictionCounts, initial);
  cohorts.clear();
  unknownCosts = 0;
}
export function recordPredictionSend(
  accepted: string,
  text: string,
  group?: ReturnType<typeof recordPredictionCost>,
): void {
  const epoch = generation;
  predictionCounts.sent++;
  if (group) {
    group.sent++;
    if (accepted === text) group.exact++;
  }
  if (accepted === text) predictionCounts.exact++;
  else predictionCounts.editedBeforeSend++;
  const apply = (score: ReturnType<typeof adoptionDistance>) => {
    if (epoch !== generation) return;
    if (score.estimatedSaved > 0 && score.normalized <= 0.5) {
      predictionCounts.useful++;
      if (group) group.useful++;
    }
    predictionCounts.estimatedSaved += score.estimatedSaved;
    predictionCounts.measuredDistances++;
    predictionCounts.normalizedDistance += score.normalized;
  };
  if (text.length < 512) {
    apply(adoptionDistance(accepted, text));
    return;
  }
  const worker = new Worker(new URL('./prediction-distance.worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = (event: MessageEvent<ReturnType<typeof adoptionDistance>>) => {
    worker.terminate();
    apply(event.data);
  };
  worker.onerror = () => {
    if (generation === epoch) predictionCounts.unavailableDistances++;
    worker.terminate();
  };
  worker.postMessage({ accepted, sent: text });
}
