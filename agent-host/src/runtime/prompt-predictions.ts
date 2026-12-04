// Sampling owns neither an agent loop nor an editor. Only the ordinary main-model response
// may supply quota evidence. A missing or stale observation is an abstention.
import { randomUUID } from 'node:crypto';
import {
  contentText,
  normalizeContext,
  type Api,
  type Model,
  type ProviderResponse,
} from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { PredictionAnswer, PredictionParams } from '@piarc/protocol';
import {
  hasPredictionOpportunity,
  predictionCandidate,
  predictionContext,
  PREDICTION_LIMITS,
} from '../harness/prompt-prediction.js';
import { predictionSystem } from '../harness/prompts/prompt-prediction.js';
import type { HostedSession } from './session-types.js';
import type { Workspace } from './workspace.js';

export function quotaAvailable(response: ProviderResponse, api: Api): boolean {
  if (response.status !== 200) return false;
  const h = response.headers;
  const number = (name: string) => {
    const raw = h[name];
    return raw && /^\d+(?:\.\d+)?$/u.test(raw) ? Number(raw) : NaN;
  };
  if (api === 'openai-codex-responses')
    return (
      !h['x-codex-rate-limit-reached-type'] &&
      ['x-codex-primary-used-percent', 'x-codex-secondary-used-percent'].every(
        (k) => number(k) < 85,
      )
    );
  // Accept explicit monetary headroom, never infer account balance from HTTP rate limits.
  return ['x-balance-remaining', 'x-key-spend-remaining', 'x-account-spend-remaining'].every(
    (k) => Number.isFinite(number(k)) && number(k) >= 1,
  );
}

export function routePrediction(
  session: Model<Api>,
  auxiliary: Model<Api> | undefined,
  route: PredictionParams['route'],
) {
  if (route === 'session') return session;
  const headers = session.headers ?? {};
  const otherHeaders = auxiliary?.headers ?? {};
  const sameHeaders =
    Object.keys(headers).length === Object.keys(otherHeaders).length &&
    Object.entries(headers).every(([key, value]) => otherHeaders[key] === value);
  const compatible =
    auxiliary?.provider === session.provider &&
    sameHeaders &&
    auxiliary.api === session.api &&
    auxiliary.baseUrl === session.baseUrl &&
    auxiliary.contextWindow >= PREDICTION_LIMITS.inputTokens &&
    auxiliary.maxTokens >= PREDICTION_LIMITS.outputTokens &&
    (session.api !== 'openai-codex-responses' || auxiliary.id === session.id);
  if (route === 'auxiliary') return compatible ? auxiliary : undefined;
  return compatible &&
    auxiliary.cost.input > 0 &&
    auxiliary.cost.input < session.cost.input &&
    auxiliary.cost.output <= session.cost.output
    ? auxiliary
    : session;
}

interface Observation {
  model: Model<Api>;
  at: number;
  available: boolean;
}
export class PromptPredictions {
  readonly #observations = new WeakMap<AgentSession, Observation>();
  readonly #consumed = new WeakMap<HostedSession, string>();
  readonly #active = new Map<HostedSession, { id: string; controller: AbortController }>();
  #revision = 0;

  observe(session: AgentSession): void {
    const stream = session.agent.streamFunction;
    session.agent.streamFunction = (model, context, options) => {
      if (options?.sessionId !== session.sessionId) return stream(model, context, options);
      this.#observations.delete(session);
      const revision = this.#revision;
      return stream(model, context, {
        ...options,
        onResponse: async (response, received) => {
          if (revision === this.#revision)
            this.#observations.set(session, {
              model,
              at: Date.now(),
              available: quotaAvailable(response, model.api),
            });
          await options.onResponse?.(response, received);
        },
      });
    };
  }

  invalidate(hosted: HostedSession): void {
    this.#observations.delete(hosted.runtime.session);
    this.#active.get(hosted)?.controller.abort();
  }

  reset(sessions: Iterable<HostedSession>): void {
    this.#revision++;
    for (const hosted of sessions) this.invalidate(hosted);
  }

  async request(
    hosted: HostedSession,
    workspace: Workspace,
    p: PredictionParams,
  ): Promise<PredictionAnswer> {
    const startedAt = performance.now();
    const skip = (outcome: string): PredictionAnswer => ({ outcome });
    const existing = this.#active.get(hosted);
    if (p.cancel) {
      if (existing?.id === p.requestId) existing.controller.abort();
      else if (!existing && hosted.projector.predictionTurn === p.turnId)
        this.#consumed.set(hosted, p.turnId);
      return skip('cancelled');
    }
    const { session } = hosted.runtime;
    const original: Model<Api> | undefined = session.model;
    const configured = workspace.preferences.auxiliary;
    const auxiliary = configured
      ? workspace.modelRuntime.getModel(configured.provider, configured.id)
      : undefined;
    const model = original ? routePrediction(original, auxiliary, p.route) : undefined;
    const current = () =>
      !hosted.closed &&
      !hosted.changingModel &&
      !session.isStreaming &&
      !session.isCompacting &&
      !hosted.preparing.size &&
      !hosted.delivering.length &&
      !hosted.queue.items.length &&
      !hosted.delegation &&
      hosted.harness.planMode.mode !== 'plan' &&
      hosted.projector.predictionTurn === p.turnId &&
      !hosted.projector.activeTurnId;
    if (
      !current() ||
      !original ||
      !model ||
      model.contextWindow < PREDICTION_LIMITS.inputTokens ||
      model.maxTokens < PREDICTION_LIMITS.outputTokens ||
      hosted.extensions?.length
    )
      return skip('ineligible');
    if (this.#consumed.get(hosted) === p.turnId) return skip('duplicate');
    this.#consumed.set(hosted, p.turnId);
    if (existing || this.#active.size >= PREDICTION_LIMITS.concurrency) return skip('busy');
    const quota = this.#observations.get(session);
    if (
      !quota?.available ||
      quota.model.provider !== model.provider ||
      quota.model.id !== original.id ||
      quota.model.baseUrl !== model.baseUrl ||
      Date.now() - quota.at > 60_000
    )
      return skip('budget');
    if (!workspace.modelRuntime.hasConfiguredAuth(model.provider)) return skip('provider');
    const manager = session.sessionManager;
    const leaf = manager.getLeafId();
    if (!leaf || hosted.projector.predictionLeaf !== leaf) return skip('history');
    // Traverse a bounded suffix before building a branch copy. Long branches abstain.
    const branch = [];
    let cursor: string | null = leaf;
    while (cursor && branch.length <= PREDICTION_LIMITS.entries) {
      const entry = manager.getEntry(cursor);
      if (!entry) return skip('history');
      branch.push(entry);
      cursor = entry.parentId;
    }
    const snapshot = predictionContext(branch.reverse());
    if (!snapshot || !hasPredictionOpportunity(snapshot)) return skip('context');
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(PREDICTION_LIMITS.deadlineMs),
    ]);
    this.#active.set(hosted, { id: p.requestId, controller });
    try {
      const dispatchedAt = performance.now();
      const response = await workspace.modelRuntime
        .streamSimple(
          model,
          normalizeContext({
            systemPrompt: predictionSystem(snapshot.recentUsers.at(-1) ?? snapshot.originalGoal),
            messages: [{ role: 'user', content: JSON.stringify(snapshot), timestamp: Date.now() }],
          }),
          {
            sessionId: randomUUID(),
            disableContinuation: true,
            cacheRetention: 'none',
            maxRetries: 0,
            timeoutMs: PREDICTION_LIMITS.deadlineMs,
            maxTokens: PREDICTION_LIMITS.outputTokens,
            ...(model.api === 'openai-codex-responses'
              ? {
                  // The Pi Codex adapter omits the standard Responses output cap. An endpoint
                  // that refuses it abstains; no unbounded retry or fallback is allowed.
                  onPayload: (body: unknown) => {
                    if (!body || typeof body !== 'object')
                      throw new Error('Invalid prediction payload');
                    return { ...body, max_output_tokens: PREDICTION_LIMITS.outputTokens };
                  },
                }
              : {}),
            signal,
          },
        )
        .result();
      const timing = {
        localMs: Math.round(dispatchedAt - startedAt),
        providerMs: Math.round(performance.now() - dispatchedAt),
      };
      const u = response.usage;
      const usage = {
        model: { provider: response.provider, id: response.model },
        input: u.input,
        output: u.output,
        cacheRead: u.cacheRead,
        cacheWrite: u.cacheWrite,
        cacheWrite1h: u.cacheWrite1h ?? 0,
        reasoning: u.reasoning ?? 0,
      };
      const accounting = u.input + u.output + u.cacheRead + u.cacheWrite > 0 ? { usage } : {};
      if (
        signal.aborted ||
        !current() ||
        manager.getLeafId() !== leaf ||
        session.model !== original
      )
        return { outcome: 'expired', ...accounting };
      if (response.stopReason !== 'stop' || response.content.some((b) => b.type === 'toolCall'))
        return { outcome: 'providerError', ...accounting };
      const phase = snapshot.actions.length ? 'toolWork' : 'conversation';
      const text = predictionCandidate(contentText(response.content), snapshot);
      return text
        ? { text, leaf, ...accounting, phase, timing, outcome: 'generated' }
        : { ...accounting, phase, timing, outcome: 'filtered' };
    } catch {
      // Provider errors can contain echoed request data. Only the outcome crosses AHP.
      return skip(signal.aborted ? 'expired' : 'providerError');
    } finally {
      this.#active.delete(hosted);
    }
  }
}
