import { classifyTurnError } from './turn-errors.js';
// The persisted conversation as items, for Core's `transcript_window` (`session/history`): the
// entries of the session's current branch, projected with the same builders and status rules
// as the live notifications (projector.ts, architecture section 5.3).
//
// | Pi entry                                  | Items                                         |
// |-------------------------------------------|-----------------------------------------------|
// | user message                              | userMessage (id: entry id), as the user wrote |
// |                                           | it when a `piarc.input` entry precedes it     |
// | assistant message                         | agentMessage / reasoning per content block    |
// |                                           | (`<entry id>#<index>`), one tool item per     |
// |                                           | tool call (id: tool call id) with the status  |
// |                                           | and output of its tool result                 |
// | compaction                                | contextCompaction (no reason: Pi keeps none)  |
// | `piarc.input` custom entry                | turn ID and any input data for the next user  |
// |                                           | message, or the following manual compaction   |
// | `piarc.reminder` custom message (with     | reminder (id: entry id)                       |
// |   `reminders`, capability `context`)      |                                               |
// | everything else                           | nothing                                       |
//
// A tool call without a result was interrupted; one in an aborted response never ran and is
// left out, as Pi leaves it out of the model's context. The interruption marker the Harness Kit
// adds after an interrupted turn (harness/interruption.ts) is bookkeeping for the model and is
// not shown.
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { HistoryItem, HistoryWindow, ItemStatus, ToolReview } from '@piarc/protocol';

import { isInterruptionMarker } from '../harness/interruption.js';
import { REMINDER_ENTRY, reminderRefs } from '../harness/reminders.js';
import { DECLINED_ENTRY, REVIEW_ENTRY } from '../harness/policy.js';
import { harnessState } from '../harness/session-harness.js';
import { SUBAGENT_STATE_ENTRY } from '../harness/subagents/definitions.js';
import { AhpError } from '../protocol/errors.js';
import { TurnText, WORK_ENTRY } from './completed-work.js';
import { branchPoints } from './branches.js';
import { modeItem, modeRecord } from './permission-mode.js';
import { INPUT_ENTRY, parseInputRecord, type UserInput } from './input.js';
import {
  agentMessage,
  contentText,
  contextCompaction,
  isObject,
  parseReview,
  reasoning,
  toolItem,
  userMessage,
} from './items.js';

/** The most items one `session/history` answer carries. */
export const MAX_HISTORY_LIMIT = 1000;

interface ToolResult {
  readonly text: string | undefined;
  readonly isError: boolean;
  readonly details: unknown;
}

interface InputRecord {
  readonly kind: 'user' | 'compact' | 'wake' | 'goal';
  readonly turnId: string | undefined;
  readonly input: UserInput | undefined;
}

/** When an entry was written, as Unix milliseconds, for the messages' times (ADR-0080). */
function entryTime(entry: SessionEntry): { readonly at?: number } {
  const at = Date.parse(entry.timestamp);
  return Number.isFinite(at) && at >= 0 ? { at } : {};
}

/** Every item of `branch` (root to leaf), in conversation order. */
export function projectHistory(
  branch: readonly SessionEntry[],
  toCanonical: (tool: string) => string,
  reminders = false,
  summaries = false,
): HistoryItem[] {
  const results = new Map<string, ToolResult>();
  const awaiting = new Map<string, string>();
  const references = new Map<string, Map<string, string>>();
  const declined = new Set<string>();
  // The Auto mode reviewer's decisions (T46).
  const reviews = new Map<string, ToolReview>();
  // A subagent run's last state, recorded after its `Agent` result (T31).
  const runs = new Map<string, unknown>();
  for (const entry of branch) {
    if (
      entry.type === 'custom' &&
      entry.customType === SUBAGENT_STATE_ENTRY &&
      isObject(entry.data) &&
      typeof entry.data.itemId === 'string'
    ) {
      runs.set(entry.data.itemId, entry.data.subagent);
    }
    if (
      entry.type === 'custom' &&
      entry.customType === DECLINED_ENTRY &&
      isObject(entry.data) &&
      typeof entry.data.toolCallId === 'string'
    ) {
      declined.add(entry.data.toolCallId);
    }
    if (
      entry.type === 'custom' &&
      entry.customType === REVIEW_ENTRY &&
      isObject(entry.data) &&
      typeof entry.data.toolCallId === 'string'
    ) {
      const review = parseReview(entry.data);
      if (review !== undefined) reviews.set(entry.data.toolCallId, review);
    }
    if (entry.type === 'message' && entry.message.role === 'user') awaiting.clear();
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      awaiting.clear();
      for (const part of entry.message.content) {
        if (part.type === 'toolCall') awaiting.set(part.id, entry.id);
      }
    }
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      const id = entry.message.toolCallId;
      const owner = awaiting.get(id);
      awaiting.delete(id);
      const details = entry.message.details;
      if (owner !== undefined && isObject(details) && typeof details.verificationId === 'string') {
        const refs = references.get(owner) ?? new Map<string, string>();
        refs.set(id, details.verificationId);
        references.set(owner, refs);
      }
      results.set(entry.message.toolCallId, {
        text: contentText(entry.message.content),
        isError: entry.message.isError,
        details: entry.message.details,
      });
    }
  }
  for (const [id, run] of runs) {
    const result = results.get(id);
    if (result !== undefined) {
      results.set(id, {
        ...result,
        details: { ...(isObject(result.details) ? result.details : {}), subagent: run },
      });
    }
  }
  const items: HistoryItem[] = [];
  const goalTurns = new Set<string>();
  let pending: InputRecord | undefined;
  let currentTurn: string | undefined;
  let turnText = new TurnText();
  for (const entry of branch) {
    if (entry.type === 'custom' && entry.customType === INPUT_ENTRY) {
      turnText = new TurnText();
      const data: unknown = entry.data;
      if (isObject(data) && data.action === 'goal' && typeof data.turnId === 'string')
        goalTurns.add(data.turnId);
      pending = {
        kind:
          isObject(data) &&
          (data.action === 'compact' || data.action === 'wake' || data.action === 'goal')
            ? data.action
            : 'user',
        turnId: isObject(data) && typeof data.turnId === 'string' ? data.turnId : undefined,
        input: parseInputRecord(data),
      };
      continue;
    }
    if (
      entry.type === 'custom' &&
      entry.customType === WORK_ENTRY &&
      isObject(entry.data) &&
      currentTurn !== undefined &&
      entry.data.turnId === currentTurn
    ) {
      const duration = entry.data.durationMs;
      const work = turnText.complete(
        typeof duration === 'number' && Number.isSafeInteger(duration) && duration >= 0
          ? duration
          : undefined,
      );
      if (work) {
        const lastAnswer = work.answers.at(-1);
        const index = items.findLastIndex(
          (row) => row.turnId === currentTurn && row.item.itemId === lastAnswer,
        );
        const answer = items[index];
        if (answer) items[index] = { ...answer, work };
      }
      continue;
    }
    const record = modeRecord(entry);
    if (record !== undefined) {
      items.push({
        entryId: entry.id,
        turnId: record.turnId ?? entry.id,
        item: modeItem(entry.id, record.mode),
      });
      continue;
    }
    if (
      reminders &&
      entry.type === 'custom_message' &&
      entry.customType === REMINDER_ENTRY &&
      typeof entry.content === 'string'
    ) {
      // A Monitor's wake (T32): the reminder is the turn's input.
      if (pending?.kind === 'wake' || pending?.kind === 'goal') {
        currentTurn = pending.turnId ?? entry.id;
        pending = undefined;
      }
      items.push({
        entryId: entry.id,
        turnId: currentTurn ?? entry.id,
        item: {
          type: 'reminder',
          itemId: entry.id,
          status: 'completed',
          reminders: reminderRefs(entry.details),
          text: entry.content.toWellFormed(),
        },
      });
      continue;
    }
    if (summaries && entry.type === 'branch_summary') {
      // "Summarize from here" (T28): the conversation after this point is a summary.
      items.push({
        entryId: entry.id,
        turnId: currentTurn ?? entry.id,
        item: contextCompaction(entry.id, 'completed', { reason: 'rewind' }),
      });
      continue;
    }
    if (entry.type === 'compaction') {
      if (pending?.kind === 'compact') {
        currentTurn = pending.turnId;
        pending = undefined;
      }
      items.push({
        entryId: entry.id,
        turnId: currentTurn ?? entry.id,
        item: contextCompaction(entry.id, 'completed', { tokensBefore: entry.tokensBefore }),
      });
      continue;
    }
    if (entry.type !== 'message') {
      continue;
    }
    const { message } = entry;
    if (message.role === 'user') {
      turnText = new TurnText();
      const text = contentText(message.content) ?? '';
      // The record belongs to this message when the message starts with what the user wrote
      // (attached PDFs' text follows it).
      const record = pending?.kind === 'user' ? pending : undefined;
      const own = record?.input;
      // A slash command's message is its expansion, not what the user typed (T37).
      const matches = own === undefined || own.command !== undefined || text.startsWith(own.text);
      currentTurn = (matches ? record?.turnId : undefined) ?? entry.id;
      pending = undefined;
      items.push({
        entryId: entry.id,
        turnId: currentTurn,
        ...entryTime(entry),
        item: userMessage(entry.id, text, matches ? own : undefined),
      });
    } else if (message.role === 'assistant' && !isInterruptionMarker(message)) {
      turnText.message(entry.id, message);
      items.push(
        ...assistantItems(
          entry.id,
          currentTurn ?? entry.id,
          entryTime(entry),
          message,
          results,
          { declined, reviews },
          toCanonical,
        ),
      );
    }
  }
  return items.map((row) => {
    if (row.failure && row.turnId && goalTurns.has(row.turnId))
      return { ...row, failure: { ...row.failure, retryable: false } };
    const reference = references.get(row.entryId)?.get(row.item.itemId);
    return reference === undefined ? row : { ...row, verificationId: reference };
  });
}

function assistantItems(
  entryId: string,
  turnId: string,
  time: { readonly at?: number },
  message: Extract<SessionEntry, { type: 'message' }>['message'] & { role: 'assistant' },
  results: ReadonlyMap<string, ToolResult>,
  marks: {
    readonly declined: ReadonlySet<string>;
    readonly reviews: ReadonlyMap<string, ToolReview>;
  },
  toCanonical: (tool: string) => string,
): HistoryItem[] {
  const { declined, reviews } = marks;
  const textStatus: ItemStatus =
    message.stopReason === 'aborted'
      ? 'interrupted'
      : message.stopReason === 'error'
        ? 'failed'
        : 'completed';
  const ran = message.stopReason !== 'aborted' && message.stopReason !== 'error';
  const items: HistoryItem[] = [];
  message.content.forEach((part, index) => {
    const itemId = `${entryId}#${String(index)}`;
    if (part.type === 'text') {
      items.push({
        entryId,
        turnId,
        ...time,
        item: agentMessage(itemId, textStatus, part.text.toWellFormed()),
      });
    } else if (part.type === 'thinking') {
      items.push({
        entryId,
        turnId,
        item: reasoning(itemId, textStatus, part.thinking.toWellFormed()),
      });
    } else if (ran) {
      const result = results.get(part.id);
      const status: ItemStatus =
        declined.has(part.id) ||
        (isObject(result?.details) && result.details.approvalExpired === true)
          ? 'declined'
          : result === undefined
            ? 'interrupted'
            : result.isError
              ? 'failed'
              : 'completed';
      items.push({
        entryId,
        turnId,
        item: toolItem(
          part.id,
          status,
          toCanonical(part.name),
          isObject(part.arguments) ? part.arguments : {},
          result?.text,
          result?.details,
          reviews.get(part.id),
        ),
      });
    }
  });
  if (message.stopReason === 'error') {
    const errorMessage = message.errorMessage ?? '';
    const failure = classifyTurnError(message, errorMessage);
    items.push({
      entryId,
      turnId,
      ...time,
      item: agentMessage('error:' + turnId, 'failed', ''),
      failure: {
        kind: failure.kind,
        retryable: failure.retryable,
        message: errorMessage.slice(0, 2000),
      },
    });
  }
  return items;
}

/** Items `start .. start + limit` of `items`; the last `limit` when `start` is undefined. */
export function historyWindow(
  items: readonly HistoryItem[],
  start: number | undefined,
  limit: number,
): HistoryWindow {
  const total = items.length;
  const first = start === undefined ? Math.max(0, total - limit) : Math.min(start, total);
  return { start: first, total, items: items.slice(first, first + limit) };
}

/** Refuses a `session/history` limit outside 1 .. `MAX_HISTORY_LIMIT`. */
export function checkHistoryLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
    throw new AhpError(
      'invalidParams',
      `session/history: limit must be between 1 and ${String(MAX_HISTORY_LIMIT)}`,
      { details: { member: 'limit' } },
    );
  }
}

/**
 * `session/history` of the session `manager` reads (`undefined`: no file yet): the window of
 * items, the branch's plan and task list, and its branch points (capability `checkpoints`).
 */
export function historyOf(
  manager: SessionManager | undefined,
  toCanonical: (tool: string) => string,
  capabilities: { readonly context?: boolean; readonly checkpoints?: boolean } | undefined,
  start: number | undefined,
  limit: number,
): HistoryWindow {
  const branch = manager?.getBranch() ?? [];
  const checkpoints = capabilities?.checkpoints === true;
  const window = historyWindow(
    projectHistory(branch, toCanonical, capabilities?.context === true, checkpoints),
    start,
    limit,
  );
  const harness = harnessState(branch, toCanonical);
  const branches = checkpoints && manager !== undefined ? branchPoints(manager) : [];
  return {
    ...window,
    ...(harness === undefined ? {} : { harness }),
    ...(branches.length === 0 ? {} : { branches }),
  };
}

/** Keep the newest observation per requested command, the receipt IDs already bound to this
 * contract, and a small tail for semantic checks. Only current-branch items can be selected. */
export function goalEvidenceWindow(
  items: readonly HistoryItem[],
  commands: readonly string[],
  references: readonly string[],
): HistoryWindow {
  const keepCommands = new Set(commands),
    keepRefs = new Set(references),
    kept: HistoryItem[] = [];
  const keepBrowserScripts = new Set<string>();
  if (keepRefs.size > 0) {
    // A retained semantic receipt can lack an explicit target in the contract. Include
    // its newest competing attempt even when both are older than the recent window.
    for (const { item, verificationId } of items) {
      if (!verificationId || !keepRefs.has(verificationId)) continue;
      if (item.type === 'commandExecution') keepCommands.add(item.command);
      if (item.type === 'browser' && typeof item.arguments.script === 'string')
        keepBrowserScripts.add(item.arguments.script);
    }
  }
  let children = 0;
  let recent = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const row = items[i];
    if (!row) continue;
    const item = row.item;
    if (item.type === 'subagent' && item.subagent && children < 120) {
      kept.push(row);
      children++;
      continue;
    }
    if (item.type !== 'commandExecution' && item.type !== 'browser') continue;
    const target =
      item.type === 'commandExecution'
        ? keepCommands.delete(item.command)
        : typeof item.arguments.script === 'string' &&
          keepBrowserScripts.delete(item.arguments.script);
    const retained = row.verificationId != null && keepRefs.delete(row.verificationId);
    if (recent < 32 || target || retained) kept.push(row);
    recent++;
  }
  kept.reverse();
  return { start: 0, total: kept.length, items: kept };
}
