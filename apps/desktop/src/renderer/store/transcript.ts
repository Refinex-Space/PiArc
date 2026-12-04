import { mediaToolNames } from '../../shared/media-generation.js';
// One session's conversation in the renderer (architecture sections 8.2–8.4): Core's session
// notifications and history windows reduced into rows by one reducer, so the live stream and a
// reopened session show the same rows (T19). Every row has its own subscribers: a streaming
// delta re-renders only the row it extends (section 8.3, rule 3).
//
// Rows:
// - `item`: one item from Core (user message, reply, thinking, bash command, file change,
//   compaction, other tool call), with the times Core reported it started and completed.
// - `group`: consecutive tool calls other than shell commands, shown as one summary (verb,
//   object, lines added and removed) that expands to the calls; derived from the item order,
//   the same way for history and live items.
// - `optimistic`: the user's input shown at once with a `clientId`; Core's user message
//   replaces it in place (rule 1). When Core did not take it, it stays as undelivered.
// - `error`: a failed turn with Core's kind of failure and whether a retry may succeed.
// - `uncertain`: the Agent Host restarted during the turn; its outcome is unknown.
// - `working`: the last row while a turn runs.
//
// Everything the rows show comes from Core's events: item states, error kinds and retry counts
// are never inferred here (architecture principle 8).
import { inputMention } from '@piarc/protocol';
import type {
  ApprovalRequest,
  CompletedWork,
  InputAttachment,
  InputMention,
  Item,
  SubagentState,
  TurnErrorKind,
  TurnUsage,
} from '@piarc/protocol';

import { workSections, type WorkSection } from './completed-work.js';
import { sameRequest } from './approvals.js';
import { SessionContextUsage } from './context-usage.js';
import { SessionBranches } from './branches.js';
import { SessionChanges } from './changes.js';
import { SessionHarness } from './harness.js';
import type { SessionStatus } from './snapshots.js';
import type { PendingAttachment } from '../composer/attachments.js';
import type { Verification, VerificationPage } from './verification.js';

/** An attachment as the user message shows it: a stored attachment or one being sent. */
export interface AttachmentChip {
  readonly excerpt?: string;
  readonly file?: Blob;
  readonly imageKey?: string;
  readonly kind: InputAttachment['kind'];
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly pageCount?: number;
}

/** The user's input as the transcript shows it before Core echoes it. */
export interface ShownInput {
  readonly text: string;
  readonly mentions: readonly InputMention[];
  readonly attachments: readonly AttachmentChip[];
}

/** What a retry sends again: the turn's input as Core stored it. */
export interface StoredInput {
  readonly text: string;
  readonly mentions: readonly InputMention[];
  readonly attachments: readonly InputAttachment[];
}

/** Files to recover if the user resends an optimistic message after switching sessions. */
export interface DraftFiles {
  readonly pending: readonly PendingAttachment[];
  readonly stored: readonly InputAttachment[];
}

export interface VerificationReceipt {
  readonly fact: Verification;
  readonly page: VerificationPage;
  readonly unavailable?: true;
}

export interface TranscriptEntry {
  readonly entryId: string;
  readonly turnId?: string;
  /** When the entry was written (ms since the epoch), when the session file says. */
  readonly at?: number;
  readonly work?: unknown;
  readonly failure?: unknown;
  readonly receipt?: VerificationReceipt;
  readonly item: unknown;
}

export type TranscriptRow =
  | WorkSection
  | {
      readonly kind: 'item';
      readonly id: string;
      readonly turnId: string | undefined;
      readonly item: Item;
      /** Core's time of the first event of the item (ms since the epoch); absent in history. */
      readonly startedAt?: number;
      /** Core's time of `item/completed`; absent in history. */
      readonly endedAt?: number;
      /** The history entry's time (ms since the epoch), when the session file says (ADR-0080). */
      readonly at?: number;
      readonly receipt?: VerificationReceipt;
      /** A durable tool row can predate Core's verification receipts. */
      readonly historical?: boolean;
    }
  | { readonly kind: 'group'; readonly id: string; readonly members: readonly string[] }
  | {
      readonly kind: 'optimistic';
      readonly id: string;
      readonly clientId: string;
      readonly input: ShownInput;
      readonly files: DraftFiles;
      /** The turn Core started for it, once the prompt was accepted. */
      readonly turnId: string | undefined;
      readonly state: 'sending' | 'undelivered';
      /** Why it was not delivered. */
      readonly failure: string | undefined;
    }
  | {
      readonly kind: 'error';
      readonly id: string;
      readonly turnId: string;
      readonly errorKind: TurnErrorKind;
      readonly message: string;
      readonly retryable: boolean;
      readonly retries?: readonly RetryObservation[];
    }
  | { readonly kind: 'uncertain'; readonly id: string; readonly turnId: string }
  | {
      readonly kind: 'approval';
      readonly id: string;
      readonly request: ApprovalRequest;
      readonly turnId?: string;
    }
  | { readonly kind: 'working'; readonly id: string };

/** A bounded, content-free record of a backoff reported by the Agent Host. */
export interface RetryObservation {
  readonly attempt: number;
  readonly max: number;
  readonly at?: number;
  readonly delayMs?: number;
}

/** The running turn as the working row shows it. */
export interface TurnInfo {
  readonly predictionTurn?: string;
  readonly running: boolean;
  readonly turnId: string | undefined;
  /** Core's time of `turn/started`. */
  readonly startedAt: number | undefined;
  /** The automatic retry in progress (`turn/retrying`), until the next response arrives. */
  readonly retry: RetryObservation | undefined;
  readonly retries?: readonly RetryObservation[];
  /** The turn's usage so far (`turn/usage`). */
  readonly usage: TurnUsage | undefined;
  /** Tool items in progress, in the order they started. */
  readonly openTools: readonly string[];
  /** A compaction in progress. */
  readonly compacting: boolean;
}

/** The id of the working row. */
export const WORKING_ROW = 'working';

/** The id prefix of approval rows (`setApprovals`). */
const APPROVAL_ROW = 'approval:';

/** Whether row `id` is an approval request waiting for the user. */
export function isApprovalRow(id: string): boolean {
  return id.startsWith(APPROVAL_ROW);
}

const IDLE: TurnInfo = {
  running: false,
  turnId: undefined,
  startedAt: undefined,
  retry: undefined,
  usage: undefined,
  openTools: [],
  compacting: false,
};

/**
 * How long a session snapshot is taken as stale next to the session's own events (ms): a
 * `running` snapshot this soon after this window saw a turn end, and a non-running one this soon
 * after it saw a turn start, trail those events rather than report a turn the window missed.
 */
export const ADOPT_AFTER_MS = 1_500;

/**
 * Item types folded into a tool group: every tool call but subagents (T31), which keep a card of
 * their own. A group expands to its calls; shell commands, file changes and web searches then show
 * their own cards (ADR-0079).
 */
const GROUPED_TYPES = new Set([
  'dynamicToolCall',
  'mcpToolCall',
  'webFetch',
  'fileChange',
  'commandExecution',
  'webSearch',
  'browser',
]);

/** Host tools with rows of their own (T26): the task card, the plan card, the answered
 * questions and the next steps. */
export const OWN_ROW_TOOLS: ReadonlySet<string> = new Set([
  ...mediaToolNames,
  'AutomationCreate',
  'AutomationManage',
  'TodoWrite',
  'ExitPlanMode',
  'AskUserQuestion',
  'SuggestNextSteps',
]);

const RUN_STATUS = new Set(['running', 'completed', 'partial', 'failed', 'interrupted']);

/** A `subagent/*` notification's state, when it has the members the card reads. */
function subagentStateOf(value: unknown): SubagentState | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('sessionId' in value) ||
    !('status' in value) ||
    !('toolCalls' in value) ||
    typeof value.sessionId !== 'string' ||
    typeof value.status !== 'string' ||
    !RUN_STATUS.has(value.status) ||
    typeof value.toolCalls !== 'number'
  ) {
    return undefined;
  }
  return value as SubagentState;
}

/** A later item event must not take back the run state the `subagent/*` notifications
 * already showed: a background run's call completes with the run still going, and a stopped or
 * failed run ends its call with an error result that carries no run state. */
function keepFinishedRun(previous: Item, next: Item): Item {
  if (previous.type !== 'subagent' || next.type !== 'subagent' || previous.subagent == null) {
    return next;
  }
  if (
    next.subagent == null ||
    (previous.subagent.status !== 'running' && next.subagent.status === 'running')
  ) {
    return { ...next, subagent: previous.subagent };
  }
  return next;
}

export function isGrouped(item: Item): boolean {
  return (
    GROUPED_TYPES.has(item.type) &&
    !(item.type === 'mcpToolCall' && item.media?.length) &&
    !(item.type === 'dynamicToolCall' && OWN_ROW_TOOLS.has(item.tool))
  );
}

function isTool(item: Item): boolean {
  return 'tool' in item;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An item as Core sends it: an object with string `itemId` and `type`. System reminders
 * (T27) are rows too; only the detailed view shows them (`transcript/detail.ts`, T29). */
function isItem(value: unknown): value is Item {
  return isRecord(value) && typeof value.itemId === 'string' && typeof value.type === 'string';
}

function completedWork(value: unknown): CompletedWork | undefined {
  if (!isRecord(value) || !Array.isArray(value.progress) || !Array.isArray(value.answers))
    return undefined;
  const strings = (ids: unknown[]): ids is string[] => ids.every((id) => typeof id === 'string');
  if (!strings(value.progress) || !strings(value.answers) || value.answers.length === 0)
    return undefined;
  const durationMs = value.durationMs;
  return {
    progress: value.progress,
    answers: value.answers,
    ...(typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0
      ? { durationMs }
      : {}),
  };
}

function numberOr(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const ERROR_KINDS: readonly TurnErrorKind[] = [
  'auth',
  'quota',
  'goalStopped',
  'rateLimit',
  'provider',
  'network',
  'contextOverflow',
  'invalidRequest',
  'internal',
];

function errorKindOf(value: unknown): TurnErrorKind {
  return ERROR_KINDS.find((kind) => kind === value) ?? 'internal';
}

/** An attachment of an item or a queued input, as its chip shows it. */
export function chipOf(value: unknown): AttachmentChip[] {
  if (
    !isRecord(value) ||
    (value.kind !== 'image' &&
      value.kind !== 'pdf' &&
      value.kind !== 'text' &&
      value.kind !== 'document') ||
    typeof value.name !== 'string' ||
    typeof value.mimeType !== 'string'
  ) {
    return [];
  }
  const size = isRecord(value.blob) ? numberOr(value.blob.size) : numberOr(value.size);
  const extension = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
  }[value.mimeType];
  const digest = isRecord(value.blob) ? value.blob.sha256 : undefined;
  const pageCount = numberOr(value.pageCount);
  return [
    {
      kind: value.kind,
      name: value.name,
      mimeType: value.mimeType,
      size: size ?? 0,
      ...(typeof value.excerpt === 'string' ? { excerpt: value.excerpt } : {}),
      ...(value.kind === 'image' && extension && typeof digest === 'string'
        ? { imageKey: digest + '.' + extension }
        : {}),
      ...(pageCount === undefined ? {} : { pageCount }),
    },
  ];
}

function usageOf(value: unknown): TurnUsage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const count = (name: string): number => numberOr(value[name]) ?? 0;
  return {
    inputTokens: count('inputTokens'),
    outputTokens: count('outputTokens'),
    cacheReadTokens: count('cacheReadTokens'),
    cacheWriteTokens: count('cacheWriteTokens'),
    cost: count('cost'),
  };
}

/** A queued input as the composer lists it. */
export interface QueuedInput {
  readonly itemId: string;
  readonly kind: 'steer' | 'followUp';
  readonly text: string;
  readonly attachments: readonly AttachmentChip[];
  /** The files the text mentions, to send it again ("Send now"). */
  readonly mentions: readonly InputMention[];
  /** The stored attachments themselves, to send it again. */
  readonly stored: readonly InputAttachment[];
}

/** The mentions in `value` that have the protocol's shape. */
function mentionsOf(value: unknown): InputMention[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => inputMention(entry) ?? []);
}

/** An attachment Core stored, with its blob: what an input carries to Core. */
export function storedAttachmentOf(value: unknown): InputAttachment[] {
  const [chip] = chipOf(value);
  if (chip === undefined || !isRecord(value) || !isRecord(value.blob)) return [];
  const { path, sha256, size } = value.blob;
  if (typeof path !== 'string' || typeof sha256 !== 'string' || typeof size !== 'number') {
    return [];
  }
  return [
    {
      kind: chip.kind,
      ...(typeof value.excerpt === 'string' ? { excerpt: value.excerpt } : {}),
      name: chip.name,
      mimeType: chip.mimeType,
      blob: { path, sha256, size },
      ...(chip.pageCount === undefined ? {} : { pageCount: chip.pageCount }),
    },
  ];
}

function queueItemOf(value: unknown): QueuedInput[] {
  if (
    !isRecord(value) ||
    typeof value.itemId !== 'string' ||
    (value.kind !== 'steer' && value.kind !== 'followUp') ||
    typeof value.text !== 'string'
  ) {
    return [];
  }
  const raw: unknown[] = Array.isArray(value.attachments) ? value.attachments : [];
  return [
    {
      itemId: value.itemId,
      kind: value.kind,
      text: value.text,
      attachments: raw.flatMap(chipOf),
      mentions: mentionsOf(value.mentions),
      stored: raw.flatMap(storedAttachmentOf),
    },
  ];
}

function optimisticId(clientId: string): string {
  return `optimistic:${clientId}`;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export class SessionTranscript {
  // Pi entry ids are local to one history. The store keeps this instance across view switches.
  private readonly cachePrefix = crypto.randomUUID();

  /** Key for this row in the window's shared presentation caches and Markdown worker. */
  cacheKey(id: string): string {
    return this.cachePrefix + '/' + id;
  }

  /** Source rows in conversation order (items, optimistic, error, uncertain). */
  private order: string[] = [];
  /** The rows shown, in order: groups in place of their members, the working row last. */
  private display: readonly string[] = [];
  private readonly rows = new Map<string, TranscriptRow>();
  private approvalIds: string[] = [];
  /** The branch's plan and task list (T26). */
  goalRevision = 0;
  readonly harness = new SessionHarness();
  readonly usage = new SessionContextUsage();
  /** Where other branches start (T28). */
  readonly branches = new SessionBranches();
  /** The files the session changed (T28). */
  readonly changes = new SessionChanges();
  private turn: TurnInfo = IDLE;
  /** The running turn came from Core's snapshot (`syncStatus`), not from `turn/started`. */
  private adopted = false;
  /** When this window last saw a turn end (`performance.now()`). */
  private turnEndedAt = Number.NEGATIVE_INFINITY;
  /** When this window saw the running turn start (`performance.now()`). */
  private turnSeenAt = Number.NEGATIVE_INFINITY;
  private queueItems: readonly QueuedInput[] = [];
  private reload = false;
  /** Cache of `userTurns`, cleared when rows are added or removed. */
  private turnStarts:
    | readonly { readonly turnId: string; readonly rowId: string; readonly text: string }[]
    | undefined;
  private loadedFrom: number | undefined;
  private historyRevision = 0;
  private readonly withVerification = new Set<string>();
  private readonly editedTurns = new Set<string>();
  private readonly rowListeners = new Map<string, Set<() => void>>();
  private todoWrites: readonly string[] = [];
  private readonly todoListeners = new Set<() => void>();

  taskWrites = (): readonly string[] => this.todoWrites;
  subscribeTaskWrites = (listener: () => void): (() => void) =>
    subscribe(this.todoListeners, listener);

  private readonly listListeners = new Set<() => void>();
  private readonly stateListeners = new Set<() => void>();
  private readonly queueListeners = new Set<() => void>();
  private readonly changeListeners = new Set<(ids: readonly string[]) => void>();

  approvalRequest(request: ApprovalRequest): ApprovalRequest | undefined {
    const row = this.rows.get(
      `${APPROVAL_ROW}${String(request.connectionEpoch)}:${request.requestId}:${String(request.revision)}`,
    );
    return row?.kind === 'approval' && row.request.sessionId === request.sessionId
      ? row.request
      : undefined;
  }

  /** Replaces the live approval rows from a revision-checked entity snapshot. */
  setApprovals(requests: readonly ApprovalRequest[]): void {
    const ids = requests.map(
      (r) => `${APPROVAL_ROW}${String(r.connectionEpoch)}:${r.requestId}:${String(r.revision)}`,
    );
    const batch = new Batch();
    for (const id of this.approvalIds) {
      if (!ids.includes(id)) {
        this.rows.delete(id);
        batch.changed.add(id);
      }
    }
    requests.forEach((request, i) => {
      const id = ids[i];
      if (id === undefined) return;
      const existing = this.rows.get(id);
      if (existing?.kind === 'approval' && sameRequest(request, existing.request)) return;
      this.rows.set(id, { kind: 'approval', id, request });
      batch.changed.add(id);
    });
    batch.list = !sameList(this.approvalIds, ids);
    this.approvalIds = ids;
    this.finish(batch);
  }

  rowIds(): readonly string[] {
    return this.display;
  }

  /** Where row `id` is in `rowIds()`, or -1; kept with the list, so rows can ask cheaply. */
  rowIndex(id: string): number {
    this.indexOf ??= new Map(this.display.map((rowId, at) => [rowId, at]));
    return this.indexOf.get(id) ?? -1;
  }

  private indexOf: Map<string, number> | undefined;

  private readonly workByAnswer = new Map<string, CompletedWork>();
  private sections: Map<string, WorkSection> | undefined;
  completedSections(): ReadonlyMap<string, WorkSection> {
    return (this.sections ??= workSections(this, this.workByAnswer));
  }

  row(id: string): TranscriptRow | undefined {
    return this.rows.get(id) ?? this.sections?.get(id);
  }

  /** Completed exchanges with an observed edit but no command or browser run have a gap. */
  verificationGap(answerId: string): 'notRun' | 'notRecorded' | undefined {
    const answer = this.rows.get(answerId);
    if (answer?.kind !== 'item' || !answer.turnId || !this.editedTurns.has(answer.turnId)) return;
    if (this.turn.running && this.turn.turnId === answer.turnId) return;
    const ids = this.exchangeOf(answerId);
    const first = this.rows.get(ids[0] ?? '');
    if (first?.kind !== 'item' || first.item.type !== 'userMessage') return;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row?.kind !== 'group') continue;
      if (
        row.members.some((member) => {
          const tool = this.rows.get(member);
          return (
            tool?.kind === 'item' &&
            tool.item.status !== 'declined' &&
            (tool.item.type === 'commandExecution' || tool.item.type === 'browser')
          );
        })
      )
        return;
    }
    return answer.historical ? 'notRecorded' : 'notRun';
  }

  isRunning(): boolean {
    return this.turn.running;
  }

  /**
   * Core's status of the session, from its entity snapshot. A window that missed this turn's
   * `turn/started` (the page loaded or subscribed while the turn ran) adopts the running turn, so
   * the composer stops and steers and the working row shows, and reads the conversation again; an
   * adopted turn ends with the snapshot when the window missed `turn/completed` too. A `running`
   * snapshot that arrives just after this window saw the turn end is stale and ignored.
   */
  syncStatus(status: SessionStatus, now: number = performance.now()): void {
    const batch = new Batch();
    if (status === 'running') {
      // This window's own prompt is on its way: its `turn/started` follows.
      const sending = this.order.some((id) => {
        const row = this.rows.get(id);
        return row?.kind === 'optimistic' && row.state === 'sending';
      });
      if (this.turn.running || sending || now - this.turnEndedAt < ADOPT_AFTER_MS) return;
      this.turn = { ...IDLE, running: true };
      this.adopted = true;
    } else if (this.turn.running && (this.adopted || now - this.turnSeenAt >= ADOPT_AFTER_MS)) {
      // An adopted turn, or one whose end this window missed (lost events), ends with Core's.
      this.turn = IDLE;
      this.adopted = false;
      this.turnEndedAt = now;
    } else {
      return;
    }
    this.reload = true;
    batch.state = true;
    batch.list = true;
    this.finish(batch);
  }

  turnInfo(): TurnInfo {
    return this.turn;
  }

  queue(): readonly QueuedInput[] {
    return this.queueItems;
  }

  /** The first user message of each turn, in order (T28: rewinding and branching start there). */
  userTurns(): readonly {
    readonly turnId: string;
    readonly rowId: string;
    readonly text: string;
  }[] {
    if (this.turnStarts === undefined) {
      const seen = new Set<string>();
      const starts: { turnId: string; rowId: string; text: string }[] = [];
      for (const id of this.order) {
        const row = this.rows.get(id);
        if (row?.kind !== 'item' || row.item.type !== 'userMessage' || row.turnId === undefined) {
          continue;
        }
        if (seen.has(row.turnId)) continue;
        seen.add(row.turnId);
        starts.push({ turnId: row.turnId, rowId: id, text: row.item.text });
      }
      this.turnStarts = starts;
    }
    return this.turnStarts;
  }

  /** Whether row `id` is the first user message of its turn. */
  isTurnStart(id: string): boolean {
    return this.userTurns().some((turn) => turn.rowId === id);
  }

  /** Core said notifications were lost: the persisted conversation must be loaded again. */
  needsReload(): boolean {
    return this.reload;
  }

  /** Whether any row came from Core (history or live). */
  hasContent(): boolean {
    return this.order.length > 0;
  }

  /**
   * Applies Core's notifications for this session (`{ method, params }`, in `seq` order).
   * Malformed or unknown notifications are skipped.
   */
  apply(notifications: readonly unknown[]): void {
    const batch = new Batch();
    for (const notification of notifications) {
      if (isRecord(notification) && isRecord(notification.params)) {
        this.applyOne(String(notification.method), notification.params, batch);
      }
    }
    this.finish(batch);
  }

  /**
   * Replaces the rows with a window of the persisted conversation (a session opened again, or
   * reloaded after lost notifications). Optimistic rows still waiting stay at the end.
   */
  load(items: readonly TranscriptEntry[], start?: number): void {
    this.historyRevision++;
    this.loadedFrom = start;
    const batch = new Batch();
    batch.listChanged = true;
    this.workByAnswer.clear();
    this.withVerification.clear();
    this.editedTurns.clear();
    const pending = this.order.filter((id) => this.rows.get(id)?.kind === 'optimistic');
    for (const id of this.order) {
      if (!pending.includes(id)) {
        this.rows.delete(id);
        batch.changed.add(id);
      }
    }
    this.order = [];
    for (const { turnId, item, at, work, receipt, failure } of items) {
      if (isItem(item) && !this.rows.has(item.itemId)) {
        if (
          isRecord(failure) &&
          turnId &&
          item.itemId === 'error:' + turnId &&
          typeof failure.message === 'string' &&
          typeof failure.retryable === 'boolean'
        ) {
          this.rows.set(item.itemId, {
            kind: 'error',
            id: item.itemId,
            turnId,
            errorKind: errorKindOf(failure.kind),
            message: failure.message,
            retryable: failure.retryable,
          });
          this.order.push(item.itemId);
          continue;
        }
        const record = completedWork(work);
        if (record) this.workByAnswer.set(item.itemId, record);
        this.rows.set(item.itemId, {
          kind: 'item',
          id: item.itemId,
          turnId,
          item,
          historical: true,
          ...(receipt === undefined ? {} : { receipt }),
          ...(at === undefined ? {} : { at }),
        });
        this.order.push(item.itemId);
        this.noteEdit(item, turnId);
        if (receipt) this.withVerification.add(item.itemId);
      }
    }
    this.order.push(...pending);
    this.reload = false;
    batch.list = true;
    batch.state = true;
    this.finish(batch);
  }

  /**
   * Puts an earlier window of the persisted conversation before the rows loaded so far (the
   * user scrolled to the top).
   */
  prepend(items: readonly TranscriptEntry[], start: number): void {
    this.loadedFrom = start;
    const batch = new Batch();
    const earlier: string[] = [];
    for (const { turnId, item, at, work, receipt, failure } of items) {
      if (isItem(item) && !this.rows.has(item.itemId)) {
        if (
          isRecord(failure) &&
          turnId &&
          item.itemId === 'error:' + turnId &&
          typeof failure.message === 'string' &&
          typeof failure.retryable === 'boolean'
        ) {
          this.rows.set(item.itemId, {
            kind: 'error',
            id: item.itemId,
            turnId,
            errorKind: errorKindOf(failure.kind),
            message: failure.message,
            retryable: failure.retryable,
          });
          earlier.push(item.itemId);
          continue;
        }
        const record = completedWork(work);
        if (record) this.workByAnswer.set(item.itemId, record);
        this.rows.set(item.itemId, {
          kind: 'item',
          id: item.itemId,
          turnId,
          item,
          historical: true,
          ...(receipt === undefined ? {} : { receipt }),
          ...(at === undefined ? {} : { at }),
        });
        earlier.push(item.itemId);
        this.noteEdit(item, turnId);
        if (receipt) this.withVerification.add(item.itemId);
      }
    }
    if (earlier.length > 0) {
      this.order = [...earlier, ...this.order];
      batch.list = true;
    }
    this.finish(batch);
  }

  verificationRevision(): number {
    return this.historyRevision;
  }

  verificationRows(): readonly VerificationReceipt[] {
    return [...this.withVerification].flatMap((id) => {
      const row = this.rows.get(id);
      return row?.kind === 'item' && row.receipt ? [row.receipt] : [];
    });
  }

  /** Refresh observations without replacing timeline rows, selections or disclosure state. */
  updateVerification(items: readonly TranscriptEntry[], revision: number): void {
    if (this.historyRevision !== revision) return;
    const batch = new Batch();
    for (const { item, turnId, receipt } of items) {
      if (!isItem(item)) continue;
      const row = this.rows.get(item.itemId);
      if (row?.kind !== 'item' || row.turnId !== turnId || row.item.type !== item.type) continue;
      if (
        item.type === 'commandExecution' &&
        row.item.type === 'commandExecution' &&
        item.command !== row.item.command
      )
        continue;
      if (
        item.type === 'browser' &&
        row.item.type === 'browser' &&
        item.arguments.script !== row.item.arguments.script
      )
        continue;
      const next =
        !receipt || (row.receipt && row.receipt.fact.attemptId !== receipt.fact.attemptId)
          ? row.receipt && { ...row.receipt, unavailable: true as const }
          : receipt;
      if (!next || JSON.stringify(row.receipt) === JSON.stringify(next)) continue;
      this.rows.set(row.id, { ...row, receipt: next });
      this.withVerification.add(row.id);
      batch.changed.add(row.id);
    }
    this.finish(batch);
  }

  verificationUnavailable(start: number, limit: number, revision: number): void {
    if (this.historyRevision !== revision) return;
    const batch = new Batch();
    for (const id of this.withVerification) {
      const row = this.rows.get(id);
      if (row?.kind !== 'item' || !row.receipt || row.receipt.unavailable) continue;
      const page = row.receipt.page;
      if (page.start !== start || page.limit > limit) continue;
      this.rows.set(id, { ...row, receipt: { ...row.receipt, unavailable: true } });
      batch.changed.add(id);
    }
    this.finish(batch);
  }

  /** Shows the user's input at once (before Core has it). */
  addOptimistic(clientId: string, input: ShownInput): void {
    const id = optimisticId(clientId);
    const batch = new Batch();
    this.rows.set(id, {
      kind: 'optimistic',
      id,
      clientId,
      input,
      files: { pending: [], stored: [] },
      turnId: undefined,
      state: 'sending',
      failure: undefined,
    });
    this.order = this.order.filter((other) => other !== id);
    this.order.push(id);
    batch.changed.add(id);
    batch.list = true;
    this.finish(batch);
  }

  /** Core accepted the input as turn `turnId`. */
  confirm(clientId: string, turnId: string, stored: readonly InputAttachment[] = []): void {
    const id = optimisticId(clientId);
    const row = this.rows.get(id);
    if (row?.kind !== 'optimistic') {
      return;
    }
    const echoed = this.order.some((other) => {
      const candidate = this.rows.get(other);
      return (
        candidate?.kind === 'item' &&
        candidate.turnId === turnId &&
        candidate.item.type === 'userMessage'
      );
    });
    if (echoed) {
      this.remove(id);
      return;
    }
    this.update(id, {
      ...row,
      turnId,
      state: 'sending',
      failure: undefined,
      files: { pending: [], stored },
    });
  }

  /** Core did not take the input: it stays, marked as not delivered, for a resend. */
  markUndelivered(clientId: string, failure: string, files?: DraftFiles): void {
    const id = optimisticId(clientId);
    const row = this.rows.get(id);
    if (row?.kind === 'optimistic' && row.turnId === undefined) {
      this.update(id, { ...row, state: 'undelivered', failure, files: files ?? row.files });
    }
  }

  /** The input is being sent again. */
  markSending(clientId: string): void {
    const id = optimisticId(clientId);
    const row = this.rows.get(id);
    if (row?.kind === 'optimistic') {
      this.update(id, { ...row, state: 'sending', failure: undefined });
    }
  }

  /** The input failed and the user gets it back: the optimistic row goes away. */
  rollback(clientId: string): void {
    this.remove(optimisticId(clientId));
  }

  /**
   * What a retry of turn `turnId` sends again: its first user message as Core stored it, or the
   * optimistic row Core accepted for it when no user message arrived.
   */
  retryInput(turnId: string): { kind: 'stored' | 'client'; input: StoredInput } | undefined {
    for (const id of this.order) {
      const row = this.rows.get(id);
      if (row?.kind === 'item' && row.turnId === turnId && row.item.type === 'userMessage') {
        return {
          kind: 'stored',
          input: {
            text: row.item.text,
            mentions: row.item.mentions ?? [],
            attachments: row.item.attachments ?? [],
          },
        };
      }
    }
    for (const id of this.order) {
      const row = this.rows.get(id);
      if (row?.kind === 'optimistic' && row.turnId === turnId) {
        return {
          kind: 'client',
          input: {
            text: row.input.text,
            mentions: row.input.mentions,
            attachments: row.files.stored,
          },
        };
      }
    }
    return undefined;
  }

  /** Index of the first loaded item of the persisted conversation; undefined before a load. */
  historyStart(): number | undefined {
    return this.loadedFrom;
  }

  /** Select the whole turn, including steers, grouped tools and the working row. Older
   * windows without turn IDs start a new exchange at each user message. */
  exchangeOf(rowId: string): readonly string[] {
    const at = this.display.indexOf(rowId);
    if (at === -1) return [];
    let current: string | undefined;
    let start = 0;
    for (const [index, id] of this.display.entries()) {
      let row = this.rows.get(id);
      if (row?.kind === 'group') row = this.rows.get(row.members[0] ?? '');
      if (row === undefined || row.kind === 'group') continue;
      const turn = row.kind === 'working' ? this.turn.turnId : row.turnId;
      const starts =
        row.kind === 'optimistic' || (row.kind === 'item' && row.item.type === 'userMessage');
      const next: string | undefined = turn ?? (starts ? id : current);
      if (next !== current) {
        if (index > at) return this.display.slice(start, index);
        current = next;
        start = index;
      }
    }
    return this.display.slice(start);
  }

  subscribeList(listener: () => void): () => void {
    return subscribe(this.listListeners, listener);
  }

  subscribeState(listener: () => void): () => void {
    return subscribe(this.stateListeners, listener);
  }

  subscribeQueue(listener: () => void): () => void {
    return subscribe(this.queueListeners, listener);
  }

  /** Every change, with the ids of the rows it changed (the streaming driver). */
  subscribeChanges(listener: (ids: readonly string[]) => void): () => void {
    return subscribe(this.changeListeners, listener);
  }

  subscribeRow(id: string, listener: () => void): () => void {
    let listeners = this.rowListeners.get(id);
    if (listeners === undefined) {
      listeners = new Set();
      this.rowListeners.set(id, listeners);
    }
    const set = listeners;
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.rowListeners.delete(id);
      }
    };
  }

  private applyOne(method: string, params: Record<string, unknown>, batch: Batch): void {
    const ts = numberOr(params.ts);
    const turnId = typeof params.turnId === 'string' ? params.turnId : '';
    // An adopted turn (`syncStatus`) learns its id from the first event that names one.
    if (this.adopted && this.turn.turnId === undefined && turnId !== '') {
      this.turn = { ...this.turn, turnId };
      batch.list = true;
      batch.state = true;
    }
    switch (method) {
      case 'turn/started':
        this.turn = { ...IDLE, running: true, turnId, startedAt: ts };
        this.adopted = false;
        this.turnSeenAt = performance.now();
        batch.state = true;
        batch.list = true;
        break;
      case 'turn/completed':
        this.onTurnCompleted(turnId, params, batch);
        break;
      case 'turn/retrying': {
        const attempt = numberOr(params.attempt);
        const max = numberOr(params.maxAttempts);
        if (turnId === this.turn.turnId && attempt !== undefined && max !== undefined) {
          const delay = numberOr(params.delayMs);
          const retry = {
            attempt,
            max,
            ...(ts === undefined ? {} : { at: ts }),
            ...(delay === undefined || delay < 0 ? {} : { delayMs: delay }),
          };
          this.turn = {
            ...this.turn,
            retry,
            retries: [...(this.turn.retries ?? []), retry].slice(-8),
          };
          batch.state = true;
        }
        break;
      }
      case 'turn/usage': {
        const usage = usageOf(params.usage);
        if (usage !== undefined) {
          this.turn = { ...this.turn, usage, retry: undefined };
          batch.state = true;
        }
        break;
      }
      case 'item/started':
      case 'item/updated':
      case 'item/completed':
        if (isItem(params.item)) {
          this.upsert(params.item, turnId, ts, method === 'item/completed', batch);
        }
        break;
      case 'item/agentMessage/delta':
      case 'item/reasoning/delta':
        this.appendDelta(params, batch);
        break;
      // A subagent run's state (T31): its card follows it, background runs after their call.
      case 'subagent/started':
      case 'subagent/progress':
      case 'subagent/completed':
        this.onSubagent(params, batch);
        break;
      case 'session/goalChanged':
        this.goalRevision++;
        batch.state = true;
        break;
      case 'session/queueChanged':
        this.queueItems = Array.isArray(params.items) ? params.items.flatMap(queueItemOf) : [];
        batch.queue = true;
        break;
      case 'session/uncertain':
        this.onUncertain(params, batch);
        break;
      // Lost notifications, or the conversation continues on another branch (T28): the rows,
      // task list and branch points are loaded again.
      case 'session/resync':
      case 'session/branchChanged':
        if (this.turn.predictionTurn) this.turn = IDLE;
        this.historyRevision++;
        this.reload = true;
        batch.state = true;
        break;
      default:
        if (!this.harness.apply(method, params) && !this.branches.apply(method, params)) {
          this.usage.apply(method, params);
        }
        break;
    }
  }

  private onSubagent(params: Record<string, unknown>, batch: Batch): void {
    const id = typeof params.itemId === 'string' ? params.itemId : undefined;
    const row = id === undefined ? undefined : this.rows.get(id);
    const state = subagentStateOf(params.subagent);
    if (id === undefined || row?.kind !== 'item' || row.item.type !== 'subagent' || !state) {
      return;
    }
    this.rows.set(id, { ...row, item: { ...row.item, subagent: state } });
    batch.changed.add(id);
  }

  private onTurnCompleted(turnId: string, params: Record<string, unknown>, batch: Batch): void {
    const retries = this.turn.turnId === turnId ? this.turn.retries : undefined;
    if (
      this.turn.running &&
      (this.turn.turnId === turnId || turnId === '' || this.turn.turnId === undefined)
    ) {
      this.turn =
        params.status === 'completed' && turnId ? { ...IDLE, predictionTurn: turnId } : IDLE;
      this.adopted = false;
      this.turnEndedAt = performance.now();
      batch.state = true;
      batch.list = true;
    }
    if (params.status === 'completed') {
      const work = completedWork(params.work);
      const id = work?.answers.at(-1);
      const row = id === undefined ? undefined : this.rows.get(id);
      if (
        work &&
        row?.kind === 'item' &&
        row.turnId === turnId &&
        row.item.type === 'agentMessage'
      ) {
        this.workByAnswer.set(row.id, work);
        batch.list = true;
        batch.listChanged = true;
      }
    }
    if (params.status === 'failed') {
      const id = `error:${turnId}`;
      if (!this.rows.has(id)) {
        this.rows.set(id, {
          kind: 'error',
          id,
          turnId,
          errorKind:
            params.errorKind === 'rateLimit' && params.retryable === false
              ? 'quota'
              : errorKindOf(params.errorKind),
          ...(retries?.length ? { retries } : {}),
          message: typeof params.errorMessage === 'string' ? params.errorMessage : '',
          retryable: params.retryable !== false,
        });
        this.order.push(id);
        batch.changed.add(id);
        batch.list = true;
      }
    }
  }

  private onUncertain(params: Record<string, unknown>, batch: Batch): void {
    const turnId = typeof params.turnId === 'string' ? params.turnId : undefined;
    if (turnId === undefined) {
      return;
    }
    const id = `uncertain:${turnId}`;
    if (!this.rows.has(id)) {
      this.rows.set(id, { kind: 'uncertain', id, turnId });
      this.order.push(id);
      batch.changed.add(id);
      batch.list = true;
    }
    if (this.turn.turnId === turnId) {
      this.turn = IDLE;
      batch.state = true;
    }
  }

  private upsert(
    item: Item,
    turnId: string,
    ts: number | undefined,
    completed: boolean,
    batch: Batch,
  ): void {
    if (completed) this.noteEdit(item, turnId);
    const existing = this.rows.get(item.itemId);
    if (existing?.kind === 'item') {
      if (
        item.type === 'dynamicToolCall' &&
        item.tool === 'TodoWrite' &&
        existing.item.status !== item.status
      )
        batch.list = true;
      this.rows.set(item.itemId, {
        ...existing,
        item: keepFinishedRun(existing.item, item),
        ...(completed && ts !== undefined ? { endedAt: ts } : {}),
      });
      batch.changed.add(item.itemId);
    } else {
      const row: TranscriptRow = {
        kind: 'item',
        id: item.itemId,
        turnId,
        item,
        ...(ts === undefined ? {} : { startedAt: ts }),
        ...(completed && ts !== undefined ? { endedAt: ts } : {}),
      };
      this.rows.set(item.itemId, row);
      batch.changed.add(item.itemId);
      batch.list = true;
      const echo = item.type === 'userMessage' ? this.optimisticFor(turnId, item.text) : undefined;
      if (echo === undefined) {
        this.order.push(item.itemId);
      } else {
        // Core's message takes the optimistic row's place.
        this.order = this.order.map((id) => (id === echo ? item.itemId : id));
        this.rows.delete(echo);
        batch.changed.add(echo);
      }
    }
    this.trackTurn(item, batch);
  }

  private noteEdit(item: Item, turnId: string | undefined): void {
    if (turnId && item.type === 'fileChange' && item.status === 'completed' && item.diff != null) {
      this.editedTurns.add(turnId);
    }
  }

  /** Open tools and compaction of the running turn (the working row). */
  private trackTurn(item: Item, batch: Batch): void {
    if (!this.turn.running) {
      return;
    }
    const open = item.status === 'inProgress';
    if (isTool(item)) {
      const has = this.turn.openTools.includes(item.itemId);
      if (open !== has) {
        this.turn = {
          ...this.turn,
          openTools: open
            ? [...this.turn.openTools, item.itemId]
            : this.turn.openTools.filter((id) => id !== item.itemId),
          retry: undefined,
        };
        batch.state = true;
      }
    } else if (item.type === 'contextCompaction' && this.turn.compacting !== open) {
      this.turn = { ...this.turn, compacting: open };
      batch.state = true;
    }
  }

  private appendDelta(params: Record<string, unknown>, batch: Batch): void {
    const { itemId, delta } = params;
    if (typeof itemId !== 'string' || typeof delta !== 'string') {
      return;
    }
    const row = this.rows.get(itemId);
    if (row?.kind !== 'item' || !('text' in row.item)) {
      return;
    }
    this.rows.set(itemId, { ...row, item: { ...row.item, text: row.item.text + delta } });
    batch.changed.add(itemId);
    if (this.turn.retry !== undefined) {
      this.turn = { ...this.turn, retry: undefined };
      batch.state = true;
    }
  }

  /** The optimistic row Core's user message of `turnId` confirms. */
  private optimisticFor(turnId: string, text: string): string | undefined {
    let unconfirmed: string | undefined;
    for (const id of this.order) {
      const row = this.rows.get(id);
      if (row?.kind !== 'optimistic') {
        continue;
      }
      if (row.turnId === turnId) {
        return id;
      }
      // The event can overtake the prompt's reply. A previous failed send with identical
      // text is still the user's to resend.
      if (row.state === 'sending' && row.turnId === undefined && row.input.text === text) {
        unconfirmed ??= id;
      }
    }
    return unconfirmed;
  }

  private update(id: string, row: TranscriptRow): void {
    const batch = new Batch();
    this.rows.set(id, row);
    batch.changed.add(id);
    this.finish(batch);
  }

  private remove(id: string): void {
    if (!this.rows.delete(id)) {
      return;
    }
    const batch = new Batch();
    this.order = this.order.filter((other) => other !== id);
    batch.changed.add(id);
    batch.list = true;
    this.finish(batch);
  }

  /** Recomputes the shown rows (groups, working row) after the order changed. */
  private relist(batch: Batch): void {
    const next: string[] = [];
    const todos: string[] = [];
    const groups = new Set<string>();
    let members: string[] = [];
    let groupTurn: string | undefined;
    const flush = (): void => {
      const first = members[0];
      if (first === undefined) {
        return;
      }
      // Thinking alone stays a row of its own; with a tool call it joins the group (ADR-0079).
      if (
        !members.some((member) => {
          const row = this.rows.get(member);
          return row?.kind === 'item' && isGrouped(row.item);
        })
      ) {
        next.push(...members);
        members = [];
        return;
      }
      const id = `group:${first}`;
      const previous = this.rows.get(id);
      if (previous?.kind !== 'group' || !sameList(previous.members, members)) {
        this.rows.set(id, { kind: 'group', id, members });
        batch.changed.add(id);
      }
      groups.add(id);
      next.push(id);
      members = [];
    };
    let exchange: string | undefined;
    const suggestions: string[] = [];
    const finishExchange = (last: boolean): void => {
      flush();
      // After a reload Core can report a running session before its turn id is known.
      const active =
        this.turn.running &&
        (this.turn.turnId === undefined ? last : this.turn.turnId === exchange);
      if (!active) next.push(...suggestions);
      suggestions.length = 0;
    };
    // A run of tool calls and the thinking between them, within one turn, is one group: text, a
    // message, a card of its own or a new turn ends it.
    for (const id of this.order) {
      const row = this.rows.get(id);
      if (!row || row.kind === 'group' || row.kind === 'working') continue;
      if (
        row.kind === 'item' &&
        row.item.type === 'dynamicToolCall' &&
        row.item.tool === 'TodoWrite' &&
        row.item.todos != null &&
        row.item.status === 'completed'
      )
        todos.push(id);
      const starts =
        row.kind === 'optimistic' || (row.kind === 'item' && row.item.type === 'userMessage');
      const turnId: string | undefined = row.turnId ?? (starts ? id : exchange);
      if (turnId !== exchange) {
        finishExchange(false);
        exchange = turnId;
      }
      if (
        row.kind === 'item' &&
        row.item.type === 'dynamicToolCall' &&
        row.item.tool === 'SuggestNextSteps'
      ) {
        suggestions.push(id);
        continue;
      }
      if (row.kind === 'item' && (isGrouped(row.item) || row.item.type === 'reasoning')) {
        if (groupTurn !== row.turnId) flush();
        groupTurn = row.turnId;
        members.push(id);
      } else {
        flush();
        next.push(id);
      }
    }
    if (!sameList(todos, this.todoWrites)) {
      this.todoWrites = todos;
      batch.todos = true;
    }
    finishExchange(true);
    next.push(...this.approvalIds);
    if (this.turn.running) {
      next.push(WORKING_ROW);
      if (!this.rows.has(WORKING_ROW)) {
        this.rows.set(WORKING_ROW, { kind: 'working', id: WORKING_ROW });
      }
    }
    for (const id of this.display) {
      if (id.startsWith('group:') && !groups.has(id)) {
        this.rows.delete(id);
      }
    }
    if (batch.listChanged || !sameList(this.display, next)) {
      this.sections = undefined;
      this.display = next;
      this.indexOf = undefined;
      batch.listChanged = true;
    }
  }

  private finish(batch: Batch): void {
    if (batch.list) {
      this.relist(batch);
      this.turnStarts = undefined;
    }
    if (batch.todos) emit(this.todoListeners);
    if (batch.listChanged) {
      emit(this.listListeners);
    }
    for (const id of batch.changed) {
      emit(this.rowListeners.get(id));
    }
    if (batch.state) {
      emit(this.stateListeners);
      emit(this.rowListeners.get(WORKING_ROW));
    }
    if (batch.queue) {
      emit(this.queueListeners);
    }
    if (batch.changed.size > 0) {
      const ids = [...batch.changed];
      for (const listener of [...this.changeListeners]) {
        listener(ids);
      }
    }
  }
}

/** What one change touched. */
class Batch {
  todos = false;
  readonly changed = new Set<string>();
  /** The order may have changed: recompute the shown rows. */
  list = false;
  /** The shown rows changed. */
  listChanged = false;
  state = false;
  queue = false;
}

function emit(listeners: Set<() => void> | undefined): void {
  for (const listener of [...(listeners ?? [])]) {
    listener();
  }
}

function subscribe<T>(set: Set<T>, listener: T): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}
