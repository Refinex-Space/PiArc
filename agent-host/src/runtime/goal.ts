import { GOAL_AUDITOR, goalNotice } from '../harness/prompts/goals.js';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { GoalAuditParams } from '@piarc/protocol';
import type { AuxiliaryModel } from '../harness/auxiliary.js';
// Context follows a goal through Pi's asynchronous run, including nested auxiliary calls.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { GoalRunParams } from '@piarc/protocol';
import { reminderMessage } from '../harness/reminders.js';
import type { CoreBridge } from './core-bridge.js';

interface Scope {
  readonly params: GoalRunParams;
  readonly signal: AbortSignal;
  tail?: Promise<unknown>;
  remaining?: number;
}
const scope = new AsyncLocalStorage<Scope>();
const executing = new Map<string, Scope>();
export function goalScope(sessionId: string) {
  return scope.getStore() ?? executing.get(sessionId);
}
export function meterGoalRequests(session: AgentSession, bridge: CoreBridge) {
  const inherited = scope.getStore();
  const original = session.agent.streamFunction;
  session.agent.streamFunction = async (model, context, options) => {
    const current = scope.getStore() ?? executing.get(session.sessionId) ?? inherited;
    if (!current) return original(model, context, options);
    const { ticket } = current.params;
    current.signal.throwIfAborted();
    const before = current.tail ?? Promise.resolve();
    const queue = Promise.withResolvers<boolean>();
    current.tail = queue.promise;
    const release = () => {
      queue.resolve(true);
    };
    await before;
    try {
      current.signal.throwIfAborted();
      const id = randomUUID();
      const output = Math.min(
        model.maxTokens,
        options?.maxTokens ?? model.maxTokens,
        current.remaining ?? current.params.remainingTokens,
      );
      const catalog = await import('@earendil-works/pi-ai/providers/all');
      const provider = catalog.getBuiltinProviders().find((id) => id === model.provider);
      const official =
        provider === undefined
          ? undefined
          : catalog
              .getBuiltinModels(provider)
              .find((m) => m.id === model.id && m.api === model.api && m.baseUrl === model.baseUrl);
      const bound =
        official === undefined ? 0 : Math.max(official.contextWindow, model.contextWindow) + output;
      const metered =
        official === undefined ||
        (!current.params.contract.budget.strictTokens &&
          bound > (current.remaining ?? current.params.remainingTokens));
      const reserved = metered ? 1 : bound;
      if (!Number.isSafeInteger(reserved) || reserved < 1)
        throw new Error('Goal token bound unavailable');
      const base = {
        caller: session.sessionId,
        ticket,
        requestId: id,
        reserved,
        metered,
        tokenBound: bound,
        model: { provider: model.provider, id: model.id },
      };
      if ((await bridge.request('goal/request', base)) !== true)
        throw new Error('Goal execution allowance unavailable');
      const signal = options?.signal
        ? AbortSignal.any([options.signal, current.signal])
        : current.signal;
      const source = await original(model, context, {
        ...options,
        signal,
        maxTokens: output,
        maxRetries: 0,
        disableContinuation: true,
      });
      const stream = createAssistantMessageEventStream();
      // Pass the terminal event only after the budget receipt reaches Core.
      void (async () => {
        try {
          for await (const event of source) {
            if (event.type === 'done' || event.type === 'error') {
              const msg = event.type === 'done' ? event.message : event.error;
              const u = msg.usage;
              const used = u.input + u.output + u.cacheRead + u.cacheWrite;
              if (used > 0) {
                current.remaining = Math.max(
                  0,
                  (current.remaining ?? current.params.remainingTokens) - used,
                );
                if (
                  (await bridge.request('goal/request', {
                    ...base,
                    used,
                    usage: {
                      input: u.input,
                      output: u.output,
                      cacheRead: u.cacheRead,
                      cacheWrite: u.cacheWrite,
                      cacheWrite1h: u.cacheWrite1h ?? 0,
                    },
                  })) !== true
                )
                  throw new Error('Goal usage settlement failed');
              } else if (event.type === 'done') {
                throw new Error('Goal usage was not reported');
              }
            }
            stream.push(event);
          }
          stream.end();
        } catch {
          const failure: AssistantMessage = {
            role: 'assistant',
            api: model.api,
            provider: model.provider,
            model: model.id,
            content: [],
            stopReason: 'error',
            errorMessage: 'Goal request delivery or usage could not be confirmed',
            timestamp: Date.now(),
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          };
          stream.push({ type: 'error', reason: 'error', error: failure });
          stream.end();
        } finally {
          release();
        }
      })();
      return stream;
    } catch (error) {
      release();
      throw error;
    }
  };
}
export async function runGoal(
  session: AgentSession,
  p: GoalRunParams,
  prepare: () => Promise<boolean>,
) {
  const remaining = p.deadline - Date.now();
  if (remaining <= 0) throw new Error('Goal execution deadline reached');
  const signal = AbortSignal.timeout(Math.min(remaining, 86_400_000));
  const current = { params: p, signal };
  executing.set(session.sessionId, current);
  const abort = () => {
    void session.abort().catch((error: unknown) => {
      console.error('[goal] deadline interrupt failed', error);
    });
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    await scope.run(current, async () => {
      if (!(await prepare())) return;
      signal.throwIfAborted();
      const message = reminderMessage([
        {
          type: 'goal',
          source: p.ticket.goalId,
          key: p.ticket.turnId,
          text: goalNotice(p),
        },
      ]);
      await session.sendCustomMessage(message, { triggerTurn: true });
    });
  } finally {
    signal.removeEventListener('abort', abort);
    if (executing.get(session.sessionId) === current) executing.delete(session.sessionId);
  }
}

export async function auditGoal(
  session: AgentSession,
  auxiliary: AuxiliaryModel | undefined,
  p: GoalAuditParams,
) {
  if (!auxiliary || !session.model) throw new Error('Independent goal assessment unavailable');
  const signal = AbortSignal.timeout(Math.max(1, Math.min(30000, p.run.deadline - Date.now())));
  const model = session.model as Model<Api>;
  const answer = await scope.run({ params: p.run, signal }, () =>
    auxiliary.complete({
      model,
      purpose: 'goalAudit',
      signal,
      maxTokens: 768,
      system: GOAL_AUDITOR,
      prompt: JSON.stringify({
        objective: p.run.contract.objective,
        constraints: p.run.contract.constraints,
        criteria: p.run.contract.criteria.filter((c) => c.method === 'semantic'),
        observations: p.observations.map((o, i) => ({ ...o, id: 'receipt-' + String(i + 1) })),
      }),
    }),
  );
  const results: unknown = JSON.parse(answer.text);
  if (!Array.isArray(results) || results.length > 32) throw new Error('Invalid goal assessment');
  const resolved = results.map((value: unknown) => {
    if (
      !value ||
      typeof value !== 'object' ||
      !('criterionId' in value) ||
      typeof value.criterionId !== 'string' ||
      !('satisfied' in value) ||
      typeof value.satisfied !== 'boolean' ||
      !('reason' in value) ||
      typeof value.reason !== 'string' ||
      value.reason.length > 1024 ||
      !('evidenceIds' in value) ||
      !Array.isArray(value.evidenceIds)
    )
      throw new Error('Invalid goal criterion verdict');
    const ids = value.evidenceIds.map((id: unknown) => {
      const match = typeof id === 'string' ? /^receipt-([1-9][0-9]?)$/u.exec(id) : undefined;
      const ref = match ? p.observations[Number(match[1]) - 1] : undefined;
      if (!ref) throw new Error('Unknown goal evidence');
      return ref.id;
    });
    return {
      criterionId: value.criterionId,
      satisfied: value.satisfied,
      reason: value.reason,
      evidenceIds: ids,
    };
  });
  return { digest: p.digest, model: model.provider + '/' + model.id, results: resolved };
}

export function exposeGoalTools(session: AgentSession, input: string | null) {
  if (
    input !== null &&
    !/(?:目标|验收条件|persistent goal|goal mode|(?:set|create|pause|resume|current|update|clear|edit|cancel|my|the|this) (?:a |the |my |current )?goal)/iu.test(
      input,
    )
  )
    return;
  const active = session.getActiveToolNames();
  const missing = ['GoalGet', 'GoalManage', 'GoalReport'].filter(
    (n) => !active.includes(n) && session.getToolDefinition(n) !== undefined,
  );
  if (missing.length) session.setActiveToolsByName([...active, ...missing]);
}
