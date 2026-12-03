import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { PolicyRecoverParams } from '@piarc/protocol';

import { describeError } from '../protocol/errors.js';
import { recoveryDecision, recoveryText } from '../protocol/recovery.js';
import type { CoreBridge } from '../runtime/core-bridge.js';
import { INPUT_ENTRY } from '../runtime/input.js';
import { isObject } from '../runtime/items.js';
import { deliveryQuery } from './interruption.js';
import { recoverCall } from './policy.js';
import { earlierDelivery, NO_DELIVERY_RECEIPT, omittedDeliveries } from './prompts/notices.js';
import { RESTORE_LIMITS } from './reinjection.js';

/** Only repaired reply pairs and duplicate-dispatch observations can require reconciliation.
 * Commands, their output and a model's summary are never evidence of this condition. */
export async function restoreDeliveries(
  entries: readonly SessionEntry[],
  bridge: CoreBridge,
  sessionId: string,
  canonical: (tool: string) => string,
  log: (message: string) => void,
): Promise<string[]> {
  const candidates: { query: Omit<PolicyRecoverParams, 'sessionId'>; attempt?: string }[] = [];
  let turnId: string | undefined;
  let batch: AssistantMessage | undefined;
  const answered = new Set<string>();
  let omitted = 0;
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === INPUT_ENTRY) {
      turnId =
        isObject(entry.data) && typeof entry.data.turnId === 'string'
          ? entry.data.turnId
          : undefined;
      batch = undefined;
    }
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (
      message.role === 'assistant' &&
      message.stopReason !== 'aborted' &&
      message.stopReason !== 'error'
    ) {
      batch = Array.isArray(message.content) ? message : undefined;
      answered.clear();
    }
    if (message.role === 'user') batch = undefined;
    if (message.role !== 'toolResult' || !batch || answered.has(message.toolCallId)) continue;
    answered.add(message.toolCallId);
    if (!message.isError || !isObject(message.details)) continue;
    const prior = recoveryDecision(message.details.recovery);
    if (prior?.reason !== 'recordedAttempt' && prior?.reason !== 'receiptLost') continue;
    const matches = batch.content.filter(
      (p) => p.type === 'toolCall' && p.id === message.toolCallId,
    );
    const call = matches[0];
    if (matches.length !== 1 || call?.type !== 'toolCall' || call.name !== message.toolName)
      continue;
    const query = deliveryQuery(call.id, canonical(call.name), call.arguments, turnId);
    if (!query.targetDigest) continue;
    if (candidates.length === RESTORE_LIMITS.deliveries) {
      candidates.shift();
      omitted++;
    }
    candidates.push({ query, ...(prior.attemptId ? { attempt: prior.attemptId } : {}) });
  }
  const lines: string[] = [];
  for (const { query, attempt } of candidates.reverse()) {
    try {
      const { recovery } = await recoverCall(bridge, sessionId, query);
      if (recovery?.attemptId && (attempt === undefined || recovery.attemptId === attempt)) {
        lines.push(earlierDelivery(recoveryText(recovery)));
        continue;
      }
    } catch (error) {
      log(`compaction could not reconcile a past tool delivery: ${describeError(error)}`);
    }
    // Another session may have copied the conversation without owning the original receipt.
    // Unavailable and unmatched observations carry no earlier attempt, task or authority.
    if (!lines.includes(NO_DELIVERY_RECEIPT)) lines.push(NO_DELIVERY_RECEIPT);
  }
  if (omitted) lines.push(omittedDeliveries(omitted));
  return lines;
}
