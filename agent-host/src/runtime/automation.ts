import { scheduledReminder } from '../harness/prompts/automations.js';
// A scheduled turn has a distinct persisted input, a fixed model and a bounded provider stream.
import { AhpError } from '../protocol/errors.js';
import { reminderMessage } from '../harness/reminders.js';
import { INPUT_ENTRY } from './input.js';
import type { HostedSession } from './session-types.js';
import type { AutomationAnswer, AutomationMcpGrant } from '@piarc/protocol';
export interface AutomaticInput {
  previous?: string;
  skillContext: readonly string[];
  mcpGrants: readonly AutomationMcpGrant[];
  sessionId: string;
  runId: string;
  turnId: string;
  title: string;
  prompt: string;
  scheduledAt: number;
  write: boolean;
  requests: number;
  milliseconds: number;
  maxCostCents: number | undefined;
  condition: string | undefined;
}
export async function executeAutomatic(
  hosted: HostedSession,
  input: AutomaticInput,
  permit: (model: { provider: string; id: string }) => Promise<unknown>,
): Promise<AutomationAnswer> {
  const { session } = hosted.runtime;
  const model = session.model;
  if (
    !model ||
    hosted.closed ||
    hosted.preparing.size ||
    hosted.queue.items.length ||
    hosted.extensions?.length
  )
    throw new AhpError(
      'sessionBusy',
      'Session is preparing, has queued input, or has executable extensions',
    );
  const previous = session.getActiveToolNames();
  const allowed = new Set([
    'Read',
    'Grep',
    'Glob',
    'LS',
    'AutomationManage',
    ...(input.write ? ['Edit', 'Write'] : []),
  ]);
  const names = previous.filter((n) => allowed.has(hosted.toCanonical(n)));
  const controller = new AbortController(),
    signal = AbortSignal.any([controller.signal, AbortSignal.timeout(input.milliseconds)]);
  const original = session.agent.streamFunction;
  const retries = session.settingsManager.getRetrySettings();
  const providerRetry = session.settingsManager.getProviderRetrySettings();
  let completed = false;
  let remaining = input.requests;
  let cents = input.maxCostCents;
  hosted.automation = { turn: input.turnId, controller };
  hosted.projector.beginTurn(input.turnId);
  try {
    session.settingsManager.applyOverrides({
      retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    if (input.mcpGrants.length && !hosted.mcp)
      throw new Error('MCP is unavailable for this session');
    const granted = (await hosted.mcp?.prepareScheduled(input.mcpGrants)) ?? [];
    signal.throwIfAborted();
    session.setActiveToolsByName([...names, ...granted]);
    session.agent.streamFunction = async (actual, context, options) => {
      signal.throwIfAborted();
      if (
        remaining-- <= 0 ||
        actual.provider !== model.provider ||
        actual.id !== model.id ||
        actual.baseUrl !== model.baseUrl
      )
        throw new Error('Automation model or request limit reached');
      // Reserve a conservative full-window charge before every provider request, including retries.
      if (cents !== undefined) {
        const maxRate = Math.max(
          actual.cost.input,
          actual.cost.output,
          actual.cost.cacheRead,
          actual.cost.cacheWrite,
        );
        const bound = Math.ceil(((actual.contextWindow + actual.maxTokens) * maxRate) / 10000);
        if (
          !Number.isSafeInteger(bound) ||
          bound <= 0 ||
          bound > cents ||
          actual.cost.tiers?.length
        )
          throw new Error('No authorized price bound for this automation request');
        cents -= bound;
      }
      if ((await permit({ provider: actual.provider, id: actual.id })) !== true)
        throw new Error('Automation request was not authorized');
      return original(actual, context, {
        ...options,
        signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
        disableContinuation: true,
      });
    };
    const text = scheduledReminder(input);
    session.sessionManager.appendCustomEntry(INPUT_ENTRY, {
      turnId: input.turnId,
      action: 'automation',
      from: session.sessionManager.getLeafId(),
      runId: input.runId,
    });
    await session.sendCustomMessage(
      reminderMessage([{ type: 'automation', key: input.runId, source: input.title, text }]),
      { triggerTurn: true },
    );
    signal.throwIfAborted();
    const last = session.messages.findLast((m) => m.role === 'assistant');
    if (
      last?.role === 'assistant' &&
      (last.stopReason === 'error' || last.stopReason === 'aborted')
    )
      throw new Error('Scheduled model turn failed or was interrupted');
    completed = true;
    return { outcome: 'inconclusive', summary: 'outcomeNotReported', evidence: [] };
  } finally {
    session.agent.streamFunction = original;
    session.settingsManager.applyOverrides({ retry: { ...retries, provider: providerRetry } });
    hosted.mcp?.endScheduled();
    session.setActiveToolsByName(previous);
    delete hosted.automation;
    hosted.projector.finishTurn(
      input.turnId,
      signal.aborted ? 'interrupted' : completed ? 'completed' : 'failed',
    );
  }
}
