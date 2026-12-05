import { goalScope } from '../runtime/goal.js';
import { goalNotice } from './prompts/goals.js';
import { tailShortfall } from './token-calibration.js';
import { contentChars, tokensOfChars } from './tokens.js';
// Compaction (architecture section 6.6.4, T27, ADR-0043 rules 4–7). Pi 1.5.2 decides when to
// compact (manual `/compact`, the threshold, a context overflow) and where to cut; this module
// makes the rest PiArc's:
//
// - Settings: before every run (and after a model switch) the session's `SettingsManager`
//   gets `compaction.reserveTokens` for the threshold of compaction-threshold.ts and
//   `compaction.enabled` from `autoCompactEnabled` (Core's `context/settings`) and the circuit
//   breaker. Pi's `SettingsManager.reload()` drops in-memory overrides, so they are applied
//   again each time, with T14's `retry.provider.maxRetries = 0`.
// - Summary (`session_before_compact`): PreCompact hooks first (a block cancels), then PiArc's
//   sectioned summary request (prompts/compaction.ts) with the user's focus and the hooks'
//   instructions, on the session's model through its stream function (credentials resolve
//   through ModelRuntime), without prompt caching, retried per the session's retry settings.
//   A failed summary cancels the compaction (Pi would otherwise summarize with its own
//   prompt) and is reported as the compaction's failure.
// - Afterwards (`session_compact`): PostCompact and SessionStart (`compact`) hooks; Core
//   forgets the read ranges (`fs/forgetReads`, I72); one `contextRestore` reminder with what
//   reinjection.ts gives back (and whatever else was queued) is appended to the session, so the
//   next request carries it.
// - Circuit breaker: an automatic compaction that fails, or after which the context is still at
//   or above the threshold, counts; three in a row stop automatic compaction for the session
//   (the compaction item says why). An effective automatic compaction clears the count; a
//   successful manual one also re-enables it.
import { randomUUID } from 'node:crypto';

import {
  convertToLlm,
  prepareBranchEntries,
  serializeConversation,
  type AgentSession,
  type ExtensionFactory,
  type SessionBeforeCompactEvent,
  type SessionEntry,
  type SessionManager,
} from '@earendil-works/pi-coding-agent';
import {
  contentText,
  normalizeContext,
  retryAssistantCall,
  type Api,
  type Model,
} from '@earendil-works/pi-ai';
import type { AutoCompactStop, ContextSettings, ServerContextEdit } from '@piarc/protocol';

import { describeError } from '../protocol/errors.js';
import { restoreDeliveries } from './compaction-recovery.js';
import { ServerCompaction } from './server-compaction.js';
import type { CoreBridge } from '../runtime/core-bridge.js';
import { isObject } from '../runtime/items.js';
import { modeRecord } from '../runtime/permission-mode.js';
import type { CoreIo } from '../tools/core-io.js';
import {
  branchFileFacts,
  compactedFileFacts,
  legacySummaryMessages,
  priorFileFacts,
  recordedFileFacts,
  type FileFacts,
} from './compaction-file-facts.js';
import {
  autoCompactThreshold,
  effectiveWindow,
  piReserveTokens,
  type ThresholdInput,
} from './compaction-threshold.js';
import type { ContextUsageTracker, UsageLimits } from './context-usage.js';
import type { SessionHooks } from './hooks.js';
import { currentPlan } from './plan-mode.js';
import { restoredStatus } from './prompts/notices.js';
import {
  fileLists,
  LEGACY_FILE_HISTORY,
  SUMMARY_SYSTEM,
  summaryPrompt,
  type SummaryRequest,
} from './prompts/compaction.js';
import {
  invokedSkills,
  recentFiles,
  recentNotes,
  readRestoreSources,
  restoreSections,
  type RestoredRead,
} from './reinjection.js';
import {
  REMINDER_ENTRY,
  REMINDER_MARKER,
  reminderKeys,
  reminderMessage,
  type ReminderMessage,
  type Reminders,
} from './reminders.js';
import type { SessionMemory } from './session-memory.js';
import { currentTodos } from './todos.js';
import { estimateTokens } from './tokens.js';

/** Automatic compactions in a row that fail or leave the context above the threshold before
 * automatic compaction stops. */
export const AUTO_COMPACT_FAILURE_LIMIT = 3;

/** What the projector adds to the compaction item that just ended. */
export interface CompactionNote {
  /** The summary request failed: the compaction failed with this message. */
  readonly failure?: string;
  /** The estimated context after the compaction and its restore. */
  readonly tokensAfter?: number;
  /** Automatic compaction stopped after this compaction. */
  readonly stopped?: AutoCompactStop;
}

export interface SessionCompactionOptions {
  readonly sessionId: string;
  readonly manager: SessionManager;
  readonly cwd: string;
  readonly session: () => AgentSession | undefined;
  readonly reminders: Reminders;
  readonly memory: SessionMemory;
  readonly canonical: (tool: string) => string;
  readonly usage: () => ContextUsageTracker;
  /** Core, when it enabled the `context` capability. */
  readonly bridge: CoreBridge | undefined;
  /** The session's delegated I/O (restored files), absent with Pi's own tools. */
  readonly io: CoreIo | undefined;
  readonly hooks: SessionHooks | undefined;
  /** The restore message was appended to the session (its transcript item). */
  readonly appended: (message: ReminderMessage) => void;
  readonly log: (line: string) => void;
  /** The context window of a model per the user's setting (T29); absent: the catalog's. */
  readonly serverContextEdit?: (model: Model<Api>) => ServerContextEdit | null | undefined;
  readonly contextWindow?: (model: Model<Api>) => number;
  /** Reported tokens per estimated token measured for a model (ADR-0147); absent: 1. */
  readonly tokenRatio?: (model: Model<Api>) => number;
}

/** Estimated tokens of the messages after the last response that reported its input: the part
 * of the context Pi's compaction check estimates instead of reading from a report. */
export function unreportedTail(messages: readonly unknown[]): number {
  let chars = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!isObject(message)) continue;
    if (
      message.role === 'assistant' &&
      message.stopReason !== 'error' &&
      message.stopReason !== 'aborted' &&
      isObject(message.usage) &&
      typeof message.usage.totalTokens === 'number' &&
      message.usage.totalTokens > 0
    )
      break;
    chars += contentChars(message.content);
  }
  return tokensOfChars(chars);
}

function parseSettings(value: unknown): ContextSettings | undefined {
  if (!isObject(value) || typeof value.autoCompactEnabled !== 'boolean') return undefined;
  const window = value.autoCompactWindow;
  if (
    window != null &&
    (typeof window !== 'number' || !Number.isSafeInteger(window) || window <= 0)
  )
    return undefined;
  return {
    autoCompactEnabled: value.autoCompactEnabled,
    ...(typeof window === 'number' ? { autoCompactWindow: window } : {}),
  };
}

function fileFactsText(facts: FileFacts): string {
  return fileLists(facts.readFiles, facts.modifiedFiles, facts.incompleteFileHistory);
}

/** Old session files can have incomplete receipts. Only cite a recorded error with an ID. */
function errorReceipt(message: unknown) {
  if (
    !isObject(message) ||
    message.role !== 'toolResult' ||
    message.isError !== true ||
    typeof message.toolName !== 'string' ||
    !message.toolName ||
    typeof message.toolCallId !== 'string' ||
    !message.toolCallId
  )
    return undefined;
  return { name: message.toolName, id: message.toolCallId };
}

/** PiArc's summary request (prompts/compaction.ts) on `session`'s model: the summary text and
 * the request's usage. */
async function requestSummary(session: AgentSession, request: SummaryRequest, signal: AbortSignal) {
  const model: Model<Api> | undefined = session.model;
  if (model === undefined) throw new Error('No model is selected');
  const level = session.thinkingLevel;
  const options = {
    signal,
    // A one-off request: no cache write, a routing id of its own.
    cacheRetention: 'none' as const,
    sessionId: randomUUID(),
    ...(model.reasoning && level !== 'off' ? { reasoning: level } : {}),
  };
  const context = normalizeContext({
    systemPrompt: SUMMARY_SYSTEM,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: summaryPrompt(request) }],
        timestamp: Date.now(),
      },
    ],
  });
  const stream = session.agent.streamFunction;
  const response = await retryAssistantCall(
    async () => (await stream(model, context, options)).result(),
    session.settingsManager.getRetrySettings(),
    signal,
  );
  if (response.stopReason === 'error' || response.stopReason === 'aborted') {
    throw new Error(response.errorMessage ?? 'the summary request failed');
  }
  if (response.stopReason === 'length') {
    throw new Error('the summary reached the output limit and is incomplete');
  }
  if (response.content.some((block) => block.type === 'toolCall')) {
    throw new Error('the summary request called a tool');
  }
  return { text: contentText(response.content).trim(), usage: response.usage };
}

/** PiArc's summary of `event.preparation` on `session`'s model. */
async function summarize(
  session: AgentSession,
  event: SessionBeforeCompactEvent,
  instructions: { focus?: string; hookInstructions?: string },
  canonical: (tool: string) => string,
  cwd: string,
) {
  const { preparation, branchEntries } = event;
  const qualify = (entry: Parameters<typeof priorFileFacts>[0]) =>
    `${LEGACY_FILE_HISTORY}\n\n${entry.summary}`;
  const visible = (messages: typeof preparation.messagesToSummarize) =>
    legacySummaryMessages(messages, branchEntries, qualify) ?? messages;
  const transcript = serializeConversation(convertToLlm(visible(preparation.messagesToSummarize)));
  const prefix =
    preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0
      ? serializeConversation(convertToLlm(visible(preparation.turnPrefixMessages)))
      : undefined;
  const previous = branchEntries.findLast((entry) => entry.type === 'compaction');
  const previousSummary =
    previous !== undefined && recordedFileFacts(previous) === undefined
      ? qualify(previous)
      : preparation.previousSummary;
  const files = compactedFileFacts(branchEntries, preparation.firstKeptEntryId, canonical, cwd);
  const confirmed = fileFactsText(files);
  const { text, usage } = await requestSummary(
    session,
    {
      transcript,
      fileFacts: confirmed,
      ...(prefix === undefined ? {} : { turnStart: prefix }),
      ...(previousSummary === undefined ? {} : { previousSummary }),
      ...instructions,
    },
    event.signal,
  );
  return {
    summary: text + confirmed,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage,
    details: files,
  };
}

/** One session's compaction settings, summary, restore and circuit breaker. */
export class SessionCompaction {
  readonly #o: SessionCompactionOptions;
  readonly #server = new ServerCompaction();
  #settings: ContextSettings | undefined;
  /** Automatic compactions in a row that failed or were ineffective, and the last kind. */
  #strikes = 0;
  #strike: AutoCompactStop = 'failed';
  #stopped: AutoCompactStop | undefined;
  /** This compaction's summary failure, its context afterwards, the note for its item. */
  #failure: string | undefined;
  #lastFailure: string | undefined;
  #after: number | undefined;
  #note: CompactionNote | undefined;
  #noLegacyFileHistory = false;

  constructor(options: SessionCompactionOptions) {
    this.#o = options;
  }

  serverBlockChars(message: unknown): number {
    return this.#server.blockChars(message, this.#o.session()?.model);
  }

  #input(): ThresholdInput | undefined {
    const model: Model<Api> | undefined = this.#o.session()?.model;
    if (model === undefined) return undefined;
    const window = this.#o.contextWindow?.(model) ?? model.contextWindow;
    return {
      contextWindow: model.contextWindow,
      maxOutput: model.maxTokens,
      ...(window === model.contextWindow ? {} : { contextWindowOverride: window }),
      ...(this.#settings?.autoCompactWindow == null
        ? {}
        : { autoCompactWindow: this.#settings.autoCompactWindow }),
    };
  }

  /** The automatic compaction threshold the session would have on `model` (a switch preview,
   * ADR-0147): the same settings and per-model window, the target's own limits. */
  thresholdFor(model: Model<Api>): number {
    const window = this.#o.contextWindow?.(model) ?? model.contextWindow;
    return autoCompactThreshold({
      contextWindow: model.contextWindow,
      maxOutput: model.maxTokens,
      ...(window === model.contextWindow ? {} : { contextWindowOverride: window }),
      ...(this.#settings?.autoCompactWindow == null
        ? {}
        : { autoCompactWindow: this.#settings.autoCompactWindow }),
    });
  }

  /** What the context usage is measured against. */
  limits(): UsageLimits {
    const input = this.#input();
    return {
      contextWindow: input === undefined ? 0 : effectiveWindow(input),
      autoCompactThreshold: input === undefined ? 0 : autoCompactThreshold(input),
      ...(this.#server.fallback ? { serverFallback: true } : {}),
      autoCompact:
        this.#stopped !== undefined
          ? 'stopped'
          : this.#settings?.autoCompactEnabled === false
            ? 'off'
            : 'on',
      ...(this.#stopped === undefined ? {} : { autoCompactStopped: this.#stopped }),
    };
  }

  /** Before a run or a manual compaction: Core's settings, then the session's overrides. */
  async prepare(signal?: AbortSignal): Promise<void> {
    await this.#read(signal);
    this.apply();
  }

  /** Core's settings when no run has read them yet: a reopened session's usage measures
   * against them before its first run. */
  async readSettings(): Promise<void> {
    if (this.#settings === undefined) await this.#read();
  }

  async #read(signal?: AbortSignal): Promise<void> {
    const { bridge } = this.#o;
    if (bridge === undefined) return;
    try {
      this.#settings = await bridge.requestTyped(
        'context/settings',
        { sessionId: this.#o.sessionId },
        parseSettings,
        signal === undefined ? {} : { signal },
      );
    } catch (error) {
      this.#o.log(`context/settings failed, keeping the last settings: ${describeError(error)}`);
    }
  }

  /** Applies the threshold, the switch and the retry setting to the session's settings. */
  apply(): void {
    const session = this.#o.session();
    const input = this.#input();
    const model: Model<Api> | undefined = session?.model;
    if (session === undefined) return;
    const retry = { provider: { maxRetries: 0 } };
    if (input === undefined || model === undefined) {
      session.settingsManager.applyOverrides({ retry });
      return;
    }
    const enabled = this.#settings?.autoCompactEnabled !== false;
    const strategy = this.#server.select(model, this.#o.serverContextEdit?.(model), enabled);
    // Pi checks the last report plus an estimate of what came after it: when this model counts
    // more tokens than estimated (ADR-0147), the tail's shortfall comes off the threshold.
    const ratio = this.#o.tokenRatio?.(model) ?? 1;
    const shortfall = ratio > 1 ? tailShortfall(unreportedTail(session.messages), ratio) : 0;
    const reserveTokens = piReserveTokens(
      model.contextWindow,
      autoCompactThreshold(input) - shortfall,
    );
    session.settingsManager.applyOverrides({
      retry,
      compaction: {
        enabled: enabled && strategy === 'client' && this.#stopped === undefined,
        reserveTokens,
        modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens } },
      },
    });
  }

  /** The note for the compaction item that just ended, once. */
  takeNote(): CompactionNote | undefined {
    const note = this.#note;
    this.#note = undefined;
    return note;
  }

  /** Why the latest compaction's summary failed, until the next compaction starts (the
   * error of a `/compact` turn). */
  get lastFailure(): string | undefined {
    return this.#lastFailure;
  }

  /** Counts the compaction that just ended (before it is projected). */
  ended(event: { reason: string; aborted: boolean; result?: unknown }): void {
    const failure = this.#failure;
    const wasStopped = this.#stopped;
    const succeeded = event.result !== undefined;
    const note: { -readonly [K in keyof CompactionNote]: CompactionNote[K] } = {};
    if (failure !== undefined) note.failure = failure;
    if (succeeded && this.#after !== undefined) note.tokensAfter = this.#after;
    if (event.reason === 'manual') {
      if (succeeded) {
        this.#strikes = 0;
        this.#stopped = undefined;
      }
    } else {
      const threshold = this.limits().autoCompactThreshold;
      if (failure !== undefined || (!event.aborted && !succeeded)) {
        this.#strikes += 1;
        this.#strike = 'failed';
      } else if (succeeded && (this.#after ?? 0) >= threshold) {
        this.#strikes += 1;
        this.#strike = 'ineffective';
      } else if (succeeded) {
        this.#strikes = 0;
      }
      if (this.#stopped === undefined && this.#strikes >= AUTO_COMPACT_FAILURE_LIMIT) {
        this.#stopped = this.#strike;
        note.stopped = this.#strike;
        this.#o.log(
          `automatic compaction stopped: ${this.#strike} ${String(this.#strikes)} times in a row`,
        );
      }
    }
    this.apply();
    this.#note = Object.keys(note).length === 0 ? undefined : note;
    this.#lastFailure = failure;
    this.#failure = undefined;
    this.#after = undefined;
    // The usage card shows whether automatic compaction runs.
    if (this.#stopped !== wasStopped) this.#o.usage().compacted();
  }

  async #readRestore(available: number) {
    const entries: readonly SessionEntry[] = this.#o.manager.getBranch();
    const io = this.#o.io;
    const memory = await this.#o.memory.restore().catch((error: unknown) => {
      this.#o.log(`memory restore failed: ${describeError(error)}`);
      return [];
    });
    const modeEntry = entries.findLast((e) => modeRecord(e) !== undefined);
    const failed = entries.findLast(
      (e) => e.type === 'message' && errorReceipt(e.message) !== undefined,
    );
    return readRestoreSources(
      {
        status: restoredStatus(
          modeEntry && modeRecord(modeEntry)?.mode,
          failed?.type === 'message' ? errorReceipt(failed.message) : undefined,
        ),
        deliveries: this.#o.bridge
          ? await restoreDeliveries(
              entries,
              this.#o.bridge,
              this.#o.sessionId,
              this.#o.canonical,
              this.#o.log,
            )
          : [],
        memory,
        plan: currentPlan(entries),
        todos: currentTodos(entries, this.#o.canonical),
        skills: invokedSkills(entries),
        files: io === undefined ? [] : recentFiles(entries, this.#o.canonical, this.#o.cwd),
        notes: io === undefined ? [] : recentNotes(entries, this.#o.canonical),
        readNote: async (name) => {
          if (io === undefined) return undefined;
          try {
            const read = await io.memoryApply({
              toolCallId: `restore-${randomUUID()}`,
              action: 'read',
              name,
              restore: true,
            });
            return read.text;
          } catch {
            // Gone since, or auto memory is off now.
            return undefined;
          }
        },
        readFile: async (file, maxChars): Promise<RestoredRead> => {
          if (io === undefined) return { kind: 'unreadable' };
          try {
            const text = await io.restoreText(file, maxChars);
            return text === undefined ? { kind: 'tooLong' } : { kind: 'text', text };
          } catch {
            return { kind: 'unreadable' };
          }
        },
      },
      available,
    );
  }

  async #restore(): Promise<void> {
    const active = goalScope(this.#o.sessionId);
    if (active?.params.ticket.sessionId === this.#o.sessionId) {
      const key = this.#o.reminders.uniqueKey('goal:restore');
      this.#o.reminders.enqueue(key, {
        type: 'goal',
        source: active.params.ticket.goalId,
        text: goalNotice(active.params),
      });
    }
    const usage = this.#o.usage();
    const initial = usage.estimate(this.#o.reminders.pendingMessage());
    // Leave the result strictly below Pi's inclusive trigger. A fixed context that already
    // fills the window gains nothing from repeatedly fetching the same large bodies.
    const preliminary = initial.autoCompactThreshold - 1 - initial.tokens;
    const content = preliminary > 0 ? await this.#readRestore(preliminary) : undefined;
    // A background task or hook can complete during the Core reads. Snapshot the queue and
    // the current branch after that last await, then commit exactly this delivery.
    const pending = this.#o.reminders.takeAll();
    const queued = pending.length ? reminderMessage(pending) : undefined;
    const fixed = usage.estimate(queued);
    const available =
      fixed.autoCompactThreshold -
      1 -
      fixed.tokens -
      (queued === undefined ? estimateTokens(REMINDER_MARKER) : 0);
    const sections =
      content && available > 0
        ? restoreSections(content, available, new Set(pending.map((r) => r.key)))
        : [];
    if (available <= 0) {
      this.#o.log(
        `compaction restore omitted: fixed input ${String(fixed.tokens)}, threshold ${String(fixed.autoCompactThreshold)}; continue from the retained summary or select a larger window`,
      );
    }
    const message = sections.length ? reminderMessage([...sections, ...pending]) : queued;
    if (message !== undefined) {
      this.#o.manager.appendCustomMessageEntry(
        REMINDER_ENTRY,
        message.content,
        message.display,
        message.details,
      );
      this.#o.memory.restored(sections.filter((s) => s.category === 'memory'));
      this.#o.appended(message);
    }
    this.#after = usage.compacted().tokens;
  }

  /**
   * "Summarize from here" (T28, ADR-0044 rule 5): PiArc's summary of `entries` (the turn the user
   * chose and everything after it), for Pi's `branch_summary` entry. The newest entries that fit
   * below the compaction threshold are summarized.
   */
  async summarizeBranch(entries: SessionEntry[], signal: AbortSignal) {
    const session = this.#o.session();
    if (session === undefined) throw new Error('The session is not open');
    const budget = this.limits().autoCompactThreshold;
    const { messages } = prepareBranchEntries(entries, budget > 0 ? budget : undefined);
    if (messages.length === 0) throw new Error('There is nothing to summarize from there');
    const branch = this.#o.manager.getBranch();
    const visible =
      legacySummaryMessages(
        messages,
        branch,
        (entry) => `${LEGACY_FILE_HISTORY}\n\n${entry.summary}`,
      ) ?? messages;
    const transcript = serializeConversation(convertToLlm(visible));
    const files = branchFileFacts(branch, entries, messages, this.#o.canonical, this.#o.cwd);
    const confirmed = fileFactsText(files);
    const { text, usage } = await requestSummary(
      session,
      { transcript, fileFacts: confirmed },
      signal,
    );
    return {
      summary: text + confirmed,
      details: files,
      usage,
    };
  }

  extension: ExtensionFactory = (pi) => {
    // A step's tool results grow the unreported tail before the next request's check.
    pi.on('turn_end', () => {
      this.apply();
      return undefined;
    });
    pi.on('before_agent_start', () => {
      if (this.#noLegacyFileHistory) return;
      const { manager, canonical, cwd, reminders } = this.#o;
      const projection = manager.buildSessionProjection();
      const legacy = projection.entries.flatMap(({ sourceEntry, messages }) =>
        messages.length > 0 &&
        (sourceEntry.type === 'compaction' || sourceEntry.type === 'branch_summary') &&
        recordedFileFacts(sourceEntry) === undefined
          ? [sourceEntry]
          : [],
      );
      // The registry reopens the runtime on branch changes. New summaries always carry facts.
      if (legacy.length === 0) {
        this.#noLegacyFileHistory = true;
        return;
      }
      const sent = new Set(
        projection.messages.flatMap((message) =>
          message.role === 'custom' && message.customType === REMINDER_ENTRY
            ? reminderKeys(message.details)
            : [],
        ),
      );
      const branch = manager.getBranch();
      for (const sourceEntry of legacy) {
        const key = `restore:file-history:${sourceEntry.id}`;
        if (sent.has(key)) continue;
        const facts = priorFileFacts(sourceEntry, branch, canonical, cwd);
        reminders.enqueue(key, {
          type: 'contextRestore',
          source: 'compaction',
          text: LEGACY_FILE_HISTORY + fileFactsText(facts),
        });
      }
    });
    this.#server.install(
      pi,
      () => {
        this.apply();
        this.#o.usage().compacted();
      },
      async () => this.#o.hooks?.preCompact('auto', undefined),
      async (summary) => {
        await this.#o.hooks?.postCompact('auto', summary);
      },
    );
    pi.on('session_before_compact', async (event) => {
      this.#failure = undefined;
      this.#lastFailure = undefined;
      this.#after = undefined;
      const trigger = event.reason === 'manual' ? 'manual' : 'auto';
      let hookInstructions: string | undefined;
      if (this.#o.hooks !== undefined) {
        const result = await this.#o.hooks.preCompact(trigger, event.customInstructions);
        if (result.block !== undefined) return { cancel: true };
        hookInstructions = result.instructions;
      }
      const session = this.#o.session();
      try {
        if (session === undefined) throw new Error('The session is not open');
        const focus = event.customInstructions?.trim();
        const compaction = await summarize(
          session,
          event,
          {
            ...(focus === undefined || focus === '' ? {} : { focus }),
            ...(hookInstructions === undefined || hookInstructions === ''
              ? {}
              : { hookInstructions }),
          },
          this.#o.canonical,
          this.#o.cwd,
        );
        return { compaction };
      } catch (error) {
        if (!event.signal.aborted) {
          this.#failure = describeError(error);
          this.#o.log(`compaction summary failed: ${this.#failure}`);
        }
        // Cancelled rather than thrown: Pi would summarize with its own prompt instead.
        return { cancel: true };
      }
    });

    pi.on('session_compact', async (event) => {
      const trigger = event.reason === 'manual' ? 'manual' : 'auto';
      await this.#o.hooks?.postCompact(trigger, event.compactionEntry.summary);
      if (this.#o.bridge !== undefined) {
        await this.#o.bridge
          .requestTyped('fs/forgetReads', { sessionId: this.#o.sessionId }, (value) =>
            isObject(value) ? value : undefined,
          )
          .catch((error: unknown) => {
            this.#o.log(`fs/forgetReads failed: ${describeError(error)}`);
          });
      }
      await this.#restore();
    });
  };
}
