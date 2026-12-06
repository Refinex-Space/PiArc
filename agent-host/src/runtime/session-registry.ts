import type { GoalAuditParams } from '@piarc/protocol';
import { auditGoal, exposeGoalTools, runGoal } from './goal.js';
import type { GoalRunParams } from '@piarc/protocol';
// The sessions hosted by this process: sessionId → Pi AgentSessionRuntime (architecture
// section 5.3). Every session has its own cwd, its own file-backed SessionManager under
// `<agentDir>/sessions/` and its own resource loader; they share the workspace's ModelRuntime.
//
// Turns: one accepted input (`session/prompt`, or `session/steer` / `session/followUp` on an
// idle session) is one turn. While it runs, steering messages go to Pi's queue and follow-ups
// wait in the session's input queue (queue.ts); when the turn completes, each follow-up starts
// the next turn, in queue order. An interrupted turn returns the queue to Core and is closed in
// the transcript by the Harness Kit (harness/interruption.ts).
//
// Process-wide state is the hazard of running sessions side by side (ADR-0010). This file
// never touches `process.cwd()` or `process.env`; Pi resolves relative tool paths against each
// session's cwd. The few Pi defaults that read the process-global agent directory
// (`getAgentDir()`) are pinned to PiArc's directory once, in start.ts.
import { runDelegation } from '../harness/subagents/agent-tool.js';
import { PromptPredictions } from './prompt-predictions.js';
import type { PredictionParams } from '@piarc/protocol';
import { SideChats } from './side-chat.js';
import { trackForkContext } from './fork-context.js';
import { randomUUID } from 'node:crypto';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import path from 'node:path';
import {
  getAgentDir,
  SessionManager,
  type AgentSessionEvent,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import type {
  CommitMessageAnswer,
  CommitMessageParams,
  SessionTitleAnswer,
  SessionTitleParams,
  GitAssistAnswer,
  GitAssistParams,
  HistoryWindow,
  HooksPromptResult,
  PolicyReviewParams,
  PolicyReviewResult,
  InputAccepted,
  RewindMode,
  SessionRewound,
  ModelPreferences,
  ModelRef,
  ModelsListResult,
  SessionModelSelection,
  PermissionMode,
  PromptAccepted,
  QueueState,
  SessionOpened,
  SessionRemindParams,
  SessionRemindResult,
  SessionStopped,
  SkillsCatalog,
} from '@piarc/protocol';

import { reviewCall } from '../harness/auto-review.js';
import { generateCommitMessage } from '../harness/commit-message.js';
import { generateSessionTitle } from '../harness/session-title.js';
import { generateGitAssist } from '../harness/git-assist.js';
import { judgeHook, type JudgeRequest } from '../harness/hook-judge.js';
import { recoveredCalls } from '../harness/policy.js';
import { fetchCatalog } from '../harness/subagents/definitions.js';
import type { SessionHarness } from '../harness/session-harness.js';
import { recoveryQueries, repairInterruptedTurn } from '../harness/interruption.js';
import { parseSkillsCatalog } from '../harness/skills/catalog.js';
import { executeAutomatic, type AutomaticInput } from './automation.js';
import { expandInput, withPromptCommands } from '../mcp/prompts.js';
import { changedExtensions, pluginExtensions } from './plugin-extensions.js';
import { stopFailureType } from './turn-errors.js';
import { CONCURRENCY_SAFE_TOOLS, ToolBatches } from '../harness/tool-batches.js';
import { reminderMessage } from '../harness/reminders.js';
import { AhpError, describeError } from '../protocol/errors.js';
import { DEFAULT_PROFILE, ToolNameMap } from '../tools/index.js';
import { conservativeProfile } from '../tools/profile.js';
import { withEditFormat } from '../tools/edit-presentations.js';
import { noteEditFormat } from '../harness/edit-format.js';
import { describeHarness, noteModelHarness } from '../harness/model-harness.js';
import { capabilities } from '../providers/catalog.js';
import {
  branchPoints,
  forkedManager,
  rewindToTurn,
  startsAtFork,
  summarizeFromTurn,
  switchTo,
} from './branches.js';
import { checkHistoryLimit, historyOf, projectHistory, goalEvidenceWindow } from './history.js';
import {
  composedText,
  INPUT_ENTRY,
  inputRecord,
  type PreparedInput,
  type UserInput,
} from './input.js';
import { modeRecord } from './permission-mode.js';
import { contentText } from './items.js';
import { WORK_ENTRY } from './completed-work.js';
import { Projector } from './projector.js';
import { sessionParts } from './session-parts.js';
import {
  applyDefaultEffort,
  defaultModel,
  listModels,
  previewSwitch,
  selectEffort,
  selectModel,
  type SessionDefaults,
} from './session-models.js';
import { InputQueue } from './queue.js';
import {
  checkImageInput,
  checkSessionId,
  prepareAttachments,
  stopped,
  withHookContext,
} from './session-helpers.js';
import { createSessionRuntime } from './session-runtime.js';
import { SubagentRunner } from './subagents.js';
import {
  sameChoice,
  type HostedSession,
  type Job,
  type RegistryOptions,
  type ToolChoice,
} from './session-types.js';
import type { Workspace } from './workspace.js';

export type {
  RecordedControl,
  RegistryOptions,
  SessionSinkFactory,
  ToolBackend,
} from './session-types.js';

export class SessionRegistry {
  readonly #options: RegistryOptions;
  readonly #sessions = new Map<string, HostedSession>();
  /** Opens in progress by session id: a second resume of the same id waits for the first. */
  readonly #opening = new Map<string, Promise<SessionOpened>>();
  /** Sessions closed by `#reopen` and not open again yet: settles when they are (or failed). */
  readonly #reopening = new Map<string, Promise<unknown>>();
  /** Subagent runs (T31): child sessions under these sessions, and their limits. */
  readonly subagents: SubagentRunner;

  constructor(options: RegistryOptions) {
    if (path.resolve(getAgentDir()) !== path.resolve(options.workspace.agentDir)) {
      // Pi's MCP extension and default session paths read the process-global agent directory.
      throw new Error(
        `PI_CODING_AGENT_DIR must point at ${options.workspace.agentDir}, got ${getAgentDir()}`,
      );
    }
    this.#options = options;
    this.subagents = new SubagentRunner(options, (id) => {
      const hosted = this.#sessions.get(id);
      if (hosted === undefined) return undefined;
      const { session } = hosted.runtime;
      return {
        sessionId: id,
        cwd: session.sessionManager.getCwd(),
        session,
        harness: hosted.harness,
        sink: options.sinkFor(id),
        ...(hosted.extensions === undefined ? {} : { extensions: hosted.extensions }),
        tools: () => session.getActiveToolNames().map(hosted.toCanonical),
      };
    });
  }

  readonly #predictions = new PromptPredictions();

  resetPredictions(): void {
    this.#predictions.reset(this.#sessions.values());
  }

  prediction(params: PredictionParams) {
    return this.#predictions.request(this.#get(params.sessionId), this.workspace, params);
  }

  readonly #panels = new WeakMap<HostedSession, SideChats>();

  async askSideChat(sessionId: string, panelId: string, text: string) {
    const parent = await this.#settled(sessionId);
    let panels = this.#panels.get(parent);
    if (!panels) {
      panels = new SideChats();
      this.#panels.set(parent, panels);
    }
    return panels.ask(parent, panelId, text);
  }

  controlSideChat(sessionId: string, panelId: string, close: boolean): void {
    this.#panels.get(this.#get(sessionId))?.control(panelId, close);
  }

  get size(): number {
    return this.#sessions.size;
  }

  get workspace(): Workspace {
    return this.#options.workspace;
  }

  async models(sessionId?: string): Promise<ModelsListResult> {
    const session = sessionId === undefined ? undefined : this.#get(sessionId).runtime.session;
    return listModels(this.workspace, session);
  }

  previewModelSwitch(sessionId: string, ref: ModelRef) {
    const hosted = this.#get(sessionId);
    return previewSwitch(this.workspace, hosted.runtime.session, ref, (model) =>
      hosted.harness.compaction.thresholdFor(model),
    );
  }

  async setModel(
    sessionId: string,
    ref: ModelRef,
    requested?: string,
  ): Promise<SessionModelSelection> {
    const hosted = await this.#settled(sessionId);
    this.#checkIdle(sessionId, hosted);
    hosted.changingModel = true;
    try {
      const selection = await selectModel(this.workspace, hosted.runtime.session, ref, requested);
      // The compaction threshold follows the model's window and output.
      hosted.harness.compaction.apply();
      // Another Tool Profile or Edit format means other tools: the session reopens with them
      // (T29, ADR-0146).
      if (!sameChoice(this.#choice(hosted.runtime.session.model), hosted)) {
        await this.#reopen(sessionId, hosted);
      }
      return selection;
    } finally {
      hosted.changingModel = false;
    }
  }

  /**
   * New model preferences from Core (T29): thresholds follow the windows at once; a session whose
   * Tool Profile changed reopens now when idle, after its turn otherwise.
   */
  async setPreferences(preferences: ModelPreferences): Promise<void> {
    this.resetPredictions();
    this.workspace.preferences.set(preferences);
    for (const [sessionId, hosted] of [...this.#sessions]) {
      hosted.harness.compaction.apply();
      if (sameChoice(this.#choice(hosted.runtime.session.model), hosted)) continue;
      if (hosted.projector.activeTurnId !== undefined || hosted.changingModel) {
        hosted.profileStale = true;
        continue;
      }
      await this.#reopen(sessionId, hosted);
    }
  }

  /** The Tool Profile (T29) and Edit format (ADR-0146) of `model`, as its model harness decides
   * them (ADR-0147): the user's settings, Core's endpoint assessment, the harness rules. */
  #choice(model: Model<Api> | undefined): ToolChoice {
    if (model === undefined) return { kind: 'default', edit: 'replace' };
    const harness = this.workspace.preferences.harness(model, capabilities(model).toolReliability);
    return { kind: harness.toolProfile.value, edit: harness.editFormat.value, harness };
  }

  setEffort(sessionId: string, requested: string): SessionModelSelection {
    const hosted = this.#get(sessionId);
    this.#checkIdle(sessionId, hosted);
    return selectEffort(this.workspace, hosted.runtime.session, requested);
  }

  /**
   * Creates a session in `cwd`, under `sessionId` when Core chose one; without `model`, the
   * settings' default model when it names a configured one, and the default effort (T31).
   */
  async create(
    cwd: string,
    model: ModelRef | undefined,
    sessionId: string | undefined,
    defaults: SessionDefaults = {},
    isolatedAutomation = false,
  ): Promise<SessionOpened> {
    const chosen = model ?? (await defaultModel(this.workspace, defaults.model, this.#options.log));
    const open = async (manager: SessionManager) => {
      const opened = await this.#open(
        cwd,
        manager,
        chosen,
        'startup',
        undefined,
        undefined,
        isolatedAutomation,
      );
      applyDefaultEffort(
        this.workspace,
        this.#get(opened.sessionId).runtime.session,
        defaults.effort,
      );
      return opened;
    };
    if (sessionId === undefined) {
      return open(SessionManager.create(cwd));
    }
    checkSessionId(sessionId);
    if (this.#sessions.has(sessionId)) {
      // A retried create (its first answer was lost): the session is already open.
      return this.#opened(sessionId);
    }
    return this.#once(sessionId, () =>
      open(SessionManager.create(cwd, undefined, { id: sessionId })),
    );
  }

  /** Reopens a session by id; one that never stored a message starts empty under that id. */
  async resume(sessionId: string, cwd: string, isolatedAutomation = false): Promise<SessionOpened> {
    checkSessionId(sessionId);
    if (this.#sessions.has(sessionId)) {
      return this.#opened(sessionId);
    }
    return this.#once(sessionId, () => {
      const file = SessionManager.findById(cwd, sessionId);
      const manager =
        file === undefined
          ? SessionManager.create(cwd, undefined, { id: sessionId })
          : SessionManager.open(file);
      return this.#open(
        cwd,
        manager,
        undefined,
        'resume',
        undefined,
        undefined,
        isolatedAutomation,
      );
    });
  }

  /**
   * Opens a new session whose conversation is `sessionId`'s current branch up to `entryId`, or
   * up to where turn `beforeTurn` started (T28's "branch from here"; an empty session for the
   * first turn).
   */
  async fork(
    sessionId: string,
    cwd: string,
    entryId: string | undefined,
    beforeTurn?: string,
  ): Promise<SessionOpened> {
    checkSessionId(sessionId);
    const file =
      this.#sessions.get(sessionId)?.runtime.session.sessionFile ??
      SessionManager.findById(cwd, sessionId);
    return this.#open(
      cwd,
      forkedManager(sessionId, cwd, file, entryId, beforeTurn),
      undefined,
      'fork',
    );
  }

  /**
   * Accepts a prompt; the turn runs after the response is queued. Attachments are read first
   * (input.ts), so an unreadable attachment fails the request rather than the turn.
   */
  async prompt(
    sessionId: string,
    requestId: string,
    input: UserInput,
    hookContext?: string,
  ): Promise<PromptAccepted> {
    let hosted = await this.#settled(sessionId);
    if (hosted.isolatedAutomation && hosted.runtime.session.sessionFile) {
      this.#checkIdle(sessionId, hosted);
      await this.#reopen(sessionId, hosted);
      hosted = await this.#settled(sessionId);
    }
    const known = hosted.prompts.get(requestId);
    if (known !== undefined) {
      return { turnId: known };
    }
    return this.#onceFor(hosted, requestId, async () => {
      const expanded = await this.#expandPrompt(sessionId, input);
      const prepared = withHookContext(
        await this.#prepare(sessionId, hosted, expanded.input),
        joinContext(expanded.context, hookContext),
      );
      // The session may have reopened meanwhile (`resources/reload`): the turn starts on the
      // session that is open now.
      const current = await this.#settled(sessionId);
      const again = hosted.prompts.get(requestId) ?? current.prompts.get(requestId);
      if (again !== undefined) {
        return { turnId: again };
      }
      this.#checkIdle(sessionId, current);
      const turnId = this.#startTurn(sessionId, current, { kind: 'prompt', prepared });
      current.prompts.set(requestId, turnId);
      return { turnId };
    });
  }

  /** Compacts the conversation as a turn of its own (`/compact [focus]`); the session must be
   * idle. */
  compact(sessionId: string, requestId: string, instructions?: string): PromptAccepted {
    const hosted = this.#get(sessionId);
    const known = hosted.prompts.get(requestId);
    if (known !== undefined) {
      return { turnId: known };
    }
    this.#checkIdle(sessionId, hosted);
    const turnId = this.#startTurn(sessionId, hosted, { kind: 'compact', instructions });
    hosted.prompts.set(requestId, turnId);
    return { turnId };
  }

  /**
   * Moves the conversation to before turn `turnId` (T28): as a new branch, or with the turn and
   * everything after it summarized. The session reopens on the new branch.
   */
  async rewind(sessionId: string, turnId: string, mode: RewindMode): Promise<SessionRewound> {
    const hosted = await this.#settled(sessionId);
    this.#checkIdle(sessionId, hosted);
    const manager = hosted.runtime.session.sessionManager;
    let text: string | undefined;
    if (mode === 'summarize') {
      await summarizeFromTurn(manager, turnId, (entries) =>
        hosted.harness.compaction.summarizeBranch(entries, new AbortController().signal),
      );
    } else {
      text = rewindToTurn(manager, turnId);
    }
    const opened = await this.#reopen(sessionId, hosted);
    return { ...opened, ...(text === undefined ? {} : { text }) };
  }

  /** Continues the conversation on the branch whose last entry is `entryId` (T28). */
  async switchBranch(sessionId: string, entryId: string): Promise<SessionRewound> {
    const hosted = await this.#settled(sessionId);
    this.#checkIdle(sessionId, hosted);
    switchTo(hosted.runtime.session.sessionManager, entryId);
    return this.#reopen(sessionId, hosted);
  }

  /** `resources/listSkills` and `resources/listCommands` (T37): Core's catalog from `cwd`;
   * plugins and MCP prompts (T40) join here. */
  async resources(cwd: string): Promise<SkillsCatalog> {
    const { hostTools } = this.#options;
    if (hostTools?.skills !== true) {
      throw new AhpError('methodNotFound', 'Core did not enable skills');
    }
    const catalog = await hostTools.bridge.requestTyped('skills/list', { cwd }, parseSkillsCatalog);
    return withPromptCommands(catalog, this.#options.mcp);
  }

  /** `resources/reload` (T37): skill, command, style or settings files changed; T40: packages
   * changed too, so the MCP configuration and the packages' Pi extensions are read again. */
  reloadResources(): void {
    for (const hosted of this.#sessions.values()) hosted.skills?.invalidate();
    this.#options.mcp?.refresh().catch((error: unknown) => {
      this.#options.log(`MCP configuration refresh failed: ${describeError(error)}`);
    });
    void this.#reloadExtensions();
  }

  /** Reopens idle sessions whose package extensions changed; a running one after its turn. */
  async #reloadExtensions(): Promise<void> {
    const { hostTools } = this.#options;
    if (hostTools?.plugins !== true) return;
    const changed = await changedExtensions(hostTools.bridge, this.#sessions, this.#options.log);
    for (const [sessionId, hosted] of changed) {
      if (hosted.projector.activeTurnId !== undefined || hosted.changingModel) {
        hosted.profileStale = true;
        continue;
      }
      await this.#reopen(sessionId, hosted).catch((error: unknown) => {
        this.#options.log(`[session ${sessionId}] reopen failed: ${describeError(error)}`);
      });
    }
  }

  /** `input` with a typed MCP prompt command expanded (T40), its UserPromptExpansion hooks
   * run (T41). */
  async #expandPrompt(
    sessionId: string,
    input: UserInput,
  ): Promise<{ input: UserInput; context?: string }> {
    const pool = this.#options.mcp;
    if (pool === undefined) {
      if (input.mentions.some((m) => 'command' in m && m.commandKind === 'mcpPrompt')) {
        throw new AhpError('invalidParams', 'Selected MCP prompt is unavailable');
      }
      return { input };
    }
    const hooks = this.#sessions.get(sessionId)?.hooks;
    return expandInput(
      pool,
      input,
      hooks === undefined ? undefined : (fields) => hooks.expansion(fields),
    );
  }

  /** The running turn of `sessionId` (its writes' checkpoint); a subagent's writes belong to
   * its main session's turn (T31). */
  activeTurn(sessionId: string): string | undefined {
    const root = this.subagents.rootOf(sessionId);
    return this.#sessions.get(root)?.projector.activeTurnId;
  }

  /**
   * A steering message (`kind` steer) or a follow-up: queued while a turn runs, otherwise it
   * starts a turn like a prompt.
   */
  async input(
    sessionId: string,
    requestId: string,
    input: UserInput,
    kind: 'steer' | 'followUp',
    hookContext?: string,
  ): Promise<InputAccepted> {
    const hosted = await this.#settled(sessionId);
    const known = hosted.inputs.get(requestId);
    if (known !== undefined) {
      return known;
    }
    return this.#onceFor(hosted, requestId, async () => {
      const expanded = await this.#expandPrompt(sessionId, input);
      const prepared = withHookContext(
        await this.#prepare(sessionId, hosted, expanded.input),
        joinContext(expanded.context, hookContext),
      );
      // As in `prompt`: the input goes to the session that is open now.
      const current = await this.#settled(sessionId);
      const again = hosted.inputs.get(requestId) ?? current.inputs.get(requestId);
      if (again !== undefined) {
        return again;
      }
      if (current.changingModel) throw new AhpError('sessionBusy', 'The model is changing');
      this.#checkImageInput(current, input);
      const text = composedText(prepared);
      let answer: InputAccepted;
      if (current.projector.activeTurnId === undefined) {
        answer = {
          disposition: 'started',
          turnId: this.#startTurn(sessionId, current, { kind: 'prompt', prepared }),
        };
      } else if (kind === 'steer' && !prepared.input.command?.fork) {
        this.#options.onPiEvent?.(sessionId, { control: 'steer', text });
        answer = { disposition: 'queued', itemId: await current.queue.steer(prepared) };
        current.hooks?.addContext(prepared.hookContext);
      } else {
        this.#options.onPiEvent?.(sessionId, { control: 'followUp', text });
        answer = { disposition: 'queued', itemId: current.queue.followUp(prepared) };
      }
      current.inputs.set(requestId, answer);
      return answer;
    });
  }

  async editQueue(sessionId: string, itemId: string, text: string): Promise<QueueState> {
    return { items: [...(await (await this.#settled(sessionId)).queue.edit(itemId, text))] };
  }

  async deleteQueued(sessionId: string, itemId: string): Promise<QueueState> {
    return { items: [...(await (await this.#settled(sessionId)).queue.delete(itemId))] };
  }

  async reorderQueue(sessionId: string, itemIds: readonly string[]): Promise<QueueState> {
    return { items: [...(await (await this.#settled(sessionId)).queue.reorder(itemIds))] };
  }

  /** Interrupts the running turn, waits until the session is idle and returns the queue. */
  async abort(sessionId: string): Promise<SessionStopped> {
    const hosted = await this.#settled(sessionId);
    const turnId = hosted.projector.activeTurnId;
    this.#options.onPiEvent?.(sessionId, { control: 'markAborting' });
    hosted.projector.markAborting();
    hosted.delegation?.abort();
    hosted.memory.cancel();
    const returned = hosted.queue.takeAll();
    await hosted.runtime.session.abort();
    if (turnId !== undefined) {
      hosted.projector.finishTurn(turnId, 'interrupted');
    }
    return stopped(sessionId, turnId, returned);
  }

  /** Aborts, shuts the session down (extensions get `session_shutdown`) and forgets it. */
  async close(sessionId: string): Promise<SessionStopped> {
    const hosted = await this.#settled(sessionId);
    const turnId = hosted.projector.activeTurnId;
    hosted.closed = true;
    this.#predictions.invalidate(hosted);
    this.#panels.get(hosted)?.dispose();
    // Its subagents end with it, background ones included (T31).
    hosted.delegation?.abort();
    this.subagents.abortBelow(sessionId);
    hosted.projector.markAborting();
    hosted.memory.cancel();
    const returned = hosted.queue.takeAll();
    this.#sessions.delete(sessionId);
    try {
      await hosted.runtime.dispose();
    } finally {
      if (turnId !== undefined) {
        hosted.projector.finishTurn(turnId, 'interrupted');
      }
      hosted.unsubscribe();
      this.#options.onClosed?.(sessionId);
    }
    return stopped(sessionId, turnId, returned);
  }

  /** Closes every session; failures are logged, not thrown. */
  async closeAll(): Promise<number> {
    const ids = [...this.#sessions.keys()];
    await Promise.all(
      ids.map(async (id) => {
        try {
          await this.close(id);
        } catch (error) {
          this.#options.log(`[session ${id}] close failed: ${describeError(error)}`);
        }
      }),
    );
    return ids.length;
  }

  /** The persisted conversation of a session (open or not) as items. */
  history(sessionId: string, cwd: string, start: number | undefined, limit: number): HistoryWindow {
    checkSessionId(sessionId);
    checkHistoryLimit(limit);
    const hosted = this.#sessions.get(sessionId);
    let manager = hosted?.runtime.session.sessionManager;
    let toCanonical = hosted?.toCanonical ?? ((tool: string): string => tool);
    const { tools, hostTools } = this.#options;
    if (hosted === undefined) {
      const file = SessionManager.findById(cwd, sessionId);
      manager = file === undefined ? undefined : SessionManager.open(file);
      if (tools.kind === 'core') {
        const names = new ToolNameMap(tools.profile);
        toCanonical = (tool) => names.toCanonical(tool);
      }
    }
    return historyOf(manager, toCanonical, hostTools, start, limit);
  }

  #once(sessionId: string, open: () => Promise<SessionOpened>): Promise<SessionOpened> {
    const pending = this.#opening.get(sessionId);
    if (pending !== undefined) {
      return pending;
    }
    const opening = open().finally(() => this.#opening.delete(sessionId));
    this.#opening.set(sessionId, opening);
    return opening;
  }

  /** Runs `answer` once per idempotency key while it is in progress. */
  async #onceFor<T>(
    hosted: HostedSession,
    requestId: string,
    answer: () => Promise<T>,
  ): Promise<T> {
    const pending = hosted.preparing.get(requestId);
    if (pending !== undefined) {
      return pending as Promise<T>;
    }
    const running = answer().finally(() => hosted.preparing.delete(requestId));
    hosted.preparing.set(requestId, running);
    return running;
  }

  /** Reads an input's attachments through Core (images by blob, PDFs by `fs/pdf`). */
  async #prepare(
    sessionId: string,
    hosted: HostedSession,
    input: UserInput,
  ): Promise<PreparedInput> {
    this.#checkImageInput(hosted, input);
    const { tools } = this.#options;
    return prepareAttachments(
      tools.kind === 'core' ? tools.ioFor(sessionId) : undefined,
      sessionId,
      input,
    );
  }

  #checkImageInput(hosted: HostedSession, input: UserInput): void {
    checkImageInput(this.workspace, hosted.runtime.session.model, input);
  }

  goalEvidence(
    sessionId: string,
    commands: readonly string[],
    references: readonly string[],
  ): HistoryWindow {
    if (!this.#options.goals) throw new AhpError('methodNotFound', 'Goal evidence unavailable');
    const hosted = this.#get(sessionId);
    const items = projectHistory(
      hosted.runtime.session.sessionManager.getBranch(),
      hosted.toCanonical,
      this.#options.hostTools?.context === true,
      this.#options.hostTools?.checkpoints === true,
    );
    return goalEvidenceWindow(items, commands, references);
  }
  goalDraft(id: string, command: string, objective: string): boolean {
    if (!this.#options.goals) throw new AhpError('methodNotFound', 'Goal execution unavailable');
    const hosted = this.#get(id),
      session = hosted.runtime.session,
      manager = session.sessionManager;
    if (
      manager
        .getBranch()
        .some(
          (entry) =>
            entry.type === 'message' &&
            (entry.message.role === 'user' || entry.message.role === 'assistant'),
        )
    )
      return true;
    if (hosted.projector.activeTurnId || hosted.preparing.size || hosted.changingModel)
      return false;
    const message = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: '/goal ' + objective }],
      timestamp: Date.now(),
    };
    manager.appendCustomEntry('piarc.goalDraft', { commandId: command });
    manager.appendMessage(message);
    session.agent.state.messages = [...session.agent.state.messages, message];
    return true;
  }
  async goalAudit(p: GoalAuditParams) {
    if (!this.#options.goals) throw new AhpError('methodNotFound', 'Goal assessment unavailable');
    const session = this.#get(p.run.ticket.sessionId);
    this.#checkIdle(p.run.ticket.sessionId, session);
    if (session.preparing.size || session.queue.items.length || session.extensions?.length)
      throw new AhpError('sessionBusy', 'Session is not available for goal assessment');
    return auditGoal(session.runtime.session, session.harness.auxiliary, p);
  }
  goal(input: GoalRunParams): boolean {
    if (!this.#options.goals || this.#options.tools.kind !== 'core')
      throw new AhpError('methodNotFound', 'Goal execution unavailable');
    const hosted = this.#get(input.ticket.sessionId);
    if (hosted.extensions?.length)
      throw new AhpError('permissionDenied', 'Goal execution cannot meter external Pi extensions');
    if (
      hosted.closed ||
      hosted.changingModel ||
      hosted.preparing.size ||
      hosted.queue.items.length ||
      hosted.projector.activeTurnId !== undefined
    )
      return false;
    this.#startTurn(input.ticket.sessionId, hosted, { kind: 'goal', params: input });
    return true;
  }

  async automatic(input: AutomaticInput) {
    if (!this.#options.automations)
      throw new AhpError('methodNotFound', 'Automation execution is unavailable');
    const hosted = this.#get(input.sessionId);
    this.#checkIdle(input.sessionId, hosted);
    const tools = this.#options.tools;
    if (tools.kind !== 'core')
      throw new AhpError('methodNotFound', 'Core automation service is required');
    return executeAutomatic(hosted, input, (model) =>
      tools.bridge.request('automation/permit', {
        model,
        sessionId: input.sessionId,
        runId: input.runId,
        turnId: input.turnId,
      }),
    );
  }
  async abortAutomatic(id: string, turn: string) {
    const hosted = this.#get(id);
    if (hosted.automation?.turn !== turn) return { stopped: false };
    hosted.automation.controller.abort();
    await hosted.runtime.session.abort();
    return { stopped: true };
  }

  #checkIdle(sessionId: string, hosted: HostedSession): void {
    if (hosted.changingModel) throw new AhpError('sessionBusy', 'The model is changing');
    const running = hosted.projector.activeTurnId;
    if (running !== undefined) {
      throw new AhpError('sessionBusy', `session ${sessionId} is running turn ${running}`, {
        retryable: true,
        details: { sessionId, turnId: running },
      });
    }
  }

  #opened(sessionId: string): SessionOpened {
    const { session } = this.#get(sessionId).runtime;
    const last = session.sessionManager
      .getBranch()
      .findLast((entry) => modeRecord(entry) !== undefined);
    const mode = last === undefined ? undefined : modeRecord(last)?.mode;
    return {
      sessionId,
      restoredMessages: session.messages.length,
      ...(mode === undefined ? {} : { permissionMode: mode }),
    };
  }

  /**
   * Closes and reopens `sessionId` from its file after its branch changed (T28, ADR-0044
   * rule 6): the plan, the mode, memory and the files read are those of the new branch. Hooks see
   * neither an end nor a start; the replay buffer and `seq` continue.
   */
  async #reopen(sessionId: string, hosted: HostedSession): Promise<SessionOpened> {
    const { session } = hosted.runtime;
    const file = session.sessionFile;
    if (file === undefined) {
      throw new AhpError('internalError', `session ${sessionId} has no file to reopen`);
    }
    const cwd = session.sessionManager.getCwd();
    hosted.closed = true;
    this.#predictions.invalidate(hosted);
    this.#panels.get(hosted)?.dispose();
    hosted.hooks?.mute();
    hosted.memory.cancel();
    // Requests that arrive until it is open again wait for it (`#settled`) instead of finding
    // no session: a `resources/reload` reopens idle sessions while Core may send a prompt.
    const reopened = Promise.withResolvers<undefined>();
    this.#reopening.set(sessionId, reopened.promise);
    this.#sessions.delete(sessionId);
    try {
      try {
        await hosted.runtime.dispose();
      } finally {
        hosted.unsubscribe();
      }
      return await this.#once(sessionId, () =>
        this.#open(cwd, SessionManager.open(file), undefined, 'branch'),
      );
    } finally {
      if (this.#reopening.get(sessionId) === reopened.promise) this.#reopening.delete(sessionId);
      reopened.resolve(undefined);
    }
  }

  /** Session `sessionId` once a reopen in progress has finished. */
  async #settled(sessionId: string): Promise<HostedSession> {
    await this.#reopening.get(sessionId);
    return this.#get(sessionId);
  }

  /** Record before notifying Core or publishing the row. */
  setPermissionMode(sessionId: string, mode: PermissionMode): void {
    this.#predictions.invalidate(this.#get(sessionId));
    this.#get(sessionId).harness.recordMode(mode);
  }

  /**
   * `session/remind` (T32): queues the reminder; with `wake` and an idle session, starts a
   * turn whose input is the queued reminder (a Monitor waking the session, ADR-0049 rule 6).
   */
  remind(
    sessionId: string,
    params: Pick<SessionRemindParams, 'type' | 'source' | 'text' | 'key' | 'wake'>,
  ): SessionRemindResult {
    const hosted = this.#get(sessionId);
    if (params.type === 'hookContext') {
      // A confirmed model switch happens between turns. Persist its hook context now so a
      // profile reopen or an app restart cannot drop the next request's input.
      const message = reminderMessage([
        {
          key: params.key ?? params.source,
          type: params.type,
          source: params.source,
          text: params.text,
        },
      ]);
      hosted.runtime.session.sessionManager.appendCustomMessageEntry(
        message.customType,
        message.content,
        message.display,
        message.details,
      );
      return { delivered: true };
    }
    const queued = hosted.harness.remind({
      type: params.type,
      source: params.source,
      text: params.text,
      ...(params.key == null ? {} : { key: params.key }),
    });
    if (queued === 'delivered') return { delivered: true };
    const idle =
      !hosted.closed && !hosted.changingModel && hosted.projector.activeTurnId === undefined;
    if (params.wake === true && idle) {
      return { turnId: this.#startTurn(sessionId, hosted, { kind: 'wake' }) };
    }
    return {};
  }

  /** The session's Harness Kit (`session/remind`, `session/getContextUsage`). */
  harness(sessionId: string): SessionHarness {
    return this.#get(sessionId).harness;
  }

  /**
   * `policy/review` (T46): Auto mode's reviewer on a call of session `params.sessionId` (a main
   * session or a running subagent). The user's messages come from the main session's branch,
   * the recent calls from the reviewed session's own; the usage counts in the reviewed session.
   */
  async reviewCall(params: PolicyReviewParams): Promise<PolicyReviewResult> {
    const child = this.subagents.reviewOf(params.sessionId);
    const main = await this.#settled(child?.rootId ?? params.sessionId);
    const own = child ?? {
      session: main.runtime.session,
      harness: main.harness,
      toCanonical: main.toCanonical,
    };
    const auxiliary = own.harness.auxiliary;
    const { tools, workspace } = this.#options;
    if (auxiliary === undefined || tools.kind !== 'core') {
      throw new AhpError(
        'invalidParams',
        `policy/review: session ${params.sessionId} has no model channel`,
      );
    }
    const ownBranch = own.session.sessionManager.getBranch();
    return reviewCall(
      params,
      {
        own: ownBranch,
        main: child === undefined ? ownBranch : main.runtime.session.sessionManager.getBranch(),
        toCanonical: own.toCanonical,
        ...(child === undefined ? {} : { task: child.task }),
      },
      { auxiliary, runtime: workspace.modelRuntime, preferences: workspace.preferences },
    );
  }

  /** `session/commitMessage` (ADR-0086): a commit message from session `sessionId`'s channel. */
  async commitMessage(
    sessionId: string,
    params: CommitMessageParams,
  ): Promise<CommitMessageAnswer> {
    const auxiliary = (await this.#settled(sessionId)).harness.auxiliary;
    if (auxiliary === undefined) {
      throw new AhpError(
        'invalidParams',
        `session/commitMessage: session ${sessionId} has no model channel`,
      );
    }
    return generateCommitMessage(params, {
      auxiliary,
      preferences: this.#options.workspace.preferences,
    });
  }

  /** `session/title` (ADR-0106): a title for session `sessionId` from its first message. */
  async sessionTitle(sessionId: string, params: SessionTitleParams): Promise<SessionTitleAnswer> {
    const auxiliary = (await this.#settled(sessionId)).harness.auxiliary;
    if (auxiliary === undefined) {
      throw new AhpError(
        'invalidParams',
        `session/title: session ${sessionId} has no model channel`,
      );
    }
    return generateSessionTitle(params, auxiliary);
  }

  /** `session/gitAssist` (ADR-0087): a PR description or a review from session `sessionId`'s
   * channel. */
  async gitAssist(sessionId: string, params: GitAssistParams): Promise<GitAssistAnswer> {
    const auxiliary = (await this.#settled(sessionId)).harness.auxiliary;
    if (auxiliary === undefined) {
      throw new AhpError(
        'invalidParams',
        `session/gitAssist: session ${sessionId} has no model channel`,
      );
    }
    return generateGitAssist(params, {
      auxiliary,
      preferences: this.#options.workspace.preferences,
    });
  }

  /** `hooks/prompt` (T38): one judgement for a `prompt` hook of main session `sessionId`. */
  async judgeHook(sessionId: string, request: JudgeRequest): Promise<HooksPromptResult> {
    const hosted = await this.#settled(sessionId);
    const auxiliary = hosted.harness.auxiliary;
    const { tools, workspace } = this.#options;
    if (auxiliary === undefined || tools.kind !== 'core') {
      throw new AhpError(
        'invalidParams',
        `hooks/prompt: session ${sessionId} has no model channel`,
      );
    }
    const cwd = hosted.runtime.session.sessionManager.getCwd();
    return judgeHook(request, {
      auxiliary,
      runtime: workspace.modelRuntime,
      aliases: async () => (await fetchCatalog(tools.bridge, cwd)).aliases,
    });
  }

  #startTurn(sessionId: string, hosted: HostedSession, job: Job): string {
    const turnId = job.kind === 'goal' ? job.params.ticket.turnId : `turn-${randomUUID()}`;
    this.#options.onPiEvent?.(sessionId, { control: 'beginTurn', turnId });
    this.#predictions.invalidate(hosted);
    hosted.projector.beginTurn(turnId, job.kind === 'goal');
    // Start on the next macrotask: the handler's response is queued first, so Core learns the
    // turn id before any of the turn's notifications.
    setImmediate(() => {
      void this.#run(sessionId, hosted, turnId, job);
    });
    return turnId;
  }

  async #open(
    cwd: string,
    manager: SessionManager,
    model: ModelRef | undefined,
    source: 'startup' | 'resume' | 'fork' | 'branch' = 'startup',
    chosen?: ToolChoice,
    offerWebSearch?: boolean,
    isolatedAutomation = false,
  ): Promise<SessionOpened> {
    const recovering = source === 'resume';
    const { workspace } = this.#options;
    const selected =
      model === undefined ? undefined : workspace.modelRuntime.getModel(model.provider, model.id);
    if (model !== undefined && selected === undefined) {
      throw new AhpError('invalidParams', `unknown model ${model.provider}/${model.id}`, {
        details: model,
      });
    }
    const { tools } = this.#options;
    const names = tools.kind === 'core' ? new ToolNameMap(tools.profile) : undefined;
    const toCanonical = (tool: string): string => names?.toCanonical(tool) ?? tool;
    // The Tool Profile follows the model the session opens with (T29): the requested one, else
    // the one on its branch. A wrong guess (a new session on Pi's default model) reopens below.
    const restored = manager.buildSessionContext().model;
    // So does the Edit tool's input format (ADR-0146).
    const choice =
      chosen ??
      this.#choice(
        selected ??
          (restored === null
            ? undefined
            : workspace.modelRuntime.getModel(restored.provider, restored.modelId)),
      );
    const { kind, edit: editFormat } = choice;
    const conservative = tools.kind === 'core' && kind === 'conservative';
    const profile =
      tools.kind !== 'core'
        ? DEFAULT_PROFILE
        : withEditFormat(
            conservative ? conservativeProfile(tools.profile) : tools.profile,
            editFormat,
          );
    const batches = new ToolBatches((tool) => CONCURRENCY_SAFE_TOOLS.has(toCanonical(tool)));
    // The session object exists once the runtime is created; hooks read it lazily.
    const opened: { session?: AgentSession; projector?: Projector } = {};
    const sessionLog = (line: string): void => {
      this.#options.log(`[session ${manager.getSessionId()}] ${line}`);
    };
    // The `Agent` tool lists the types Core found from the session's directory (T31).
    const agents = isolatedAutomation
      ? undefined
      : await this.subagents.hostFor(manager.getSessionId(), cwd);
    const options = { ...this.#options };
    if (isolatedAutomation) {
      delete options.hooksBridge;
      delete options.hostTools;
      delete options.memoryBridge;
      options.isTrusted = () => Promise.resolve(false);
    }
    const { harness, memory, hooks, mcp, skills } = sessionParts({
      scheduledOnly: isolatedAutomation,
      options,
      manager,
      cwd,
      source,
      profile,
      conservative,
      canonical: toCanonical,
      opened,
      log: sessionLog,
      ...(agents === undefined ? {} : { agents }),
    });
    // The session gets `Skill` when the model has skills to load now (T37).
    await skills?.catalog();
    // And WebSearch when its model searches natively or Core has a search service (T38).
    const predicted =
      selected ??
      (restored === null
        ? undefined
        : workspace.modelRuntime.getModel(restored.provider, restored.modelId));
    if (offerWebSearch === undefined) await harness.prepareWebSearch(predicted);
    else harness.webSearchOffered = offerWebSearch;
    // And Memory when auto memory is on for a trusted project (T47).
    await harness.prepareMemory();
    await harness.prepareLsp();
    // The packages' Pi extensions (T40), as Core confirmed them for this directory.
    const { hostTools } = this.#options;
    const extensions =
      !isolatedAutomation && hostTools?.plugins === true
        ? await pluginExtensions(hostTools.bridge, cwd, sessionLog)
        : undefined;
    const { runtime, trusted } = await createSessionRuntime({
      options,
      manager,
      cwd,
      ...(extensions === undefined ? {} : { extensions }),
      profile,
      conservative,
      editFormat,
      canonical: toCanonical,
      batches,
      harness,
      memory,
      hooks,
      mcp,
      model: selected,
      declined: (id) => {
        opened.projector?.markDeclined(id);
      },
      reviewed: (id, review) => {
        opened.projector?.markReviewed(id, review);
      },
      log: sessionLog,
    });
    const { session } = runtime;
    // Pi chose another model than predicted whose native search differs: decide again.
    const native = (m: Model<Api> | undefined) =>
      m !== undefined && workspace.preferences.nativeWebSearch(m);
    const offered = harness.webSearchOffered;
    const offer =
      offerWebSearch === undefined && native(session.model) !== native(predicted)
        ? await harness.prepareWebSearch(session.model)
        : offered;
    const actual = this.#choice(session.model);
    if (tools.kind === 'core' && (!sameChoice(actual, choice) || offer !== offered)) {
      // Open again with that model's tools. Nothing has run yet (extensions bind below), so no
      // hook saw this attempt.
      hooks?.mute();
      memory.cancel();
      await runtime.dispose();
      return this.#open(cwd, manager, model, source, actual, offer, isolatedAutomation);
    }
    opened.session = session;
    if (agents) trackForkContext(session);
    this.#predictions.observe(session);
    harness.compaction.apply();
    const sessionId = session.sessionId;
    const log = (line: string): void => {
      this.#options.log(`[session ${sessionId}] ${line}`);
    };
    for (const diagnostic of runtime.diagnostics) {
      log(`${diagnostic.type}: ${diagnostic.message}`);
    }
    if (runtime.modelFallbackMessage !== undefined) {
      log(runtime.modelFallbackMessage);
    }
    const sink = this.#options.sinkFor(sessionId);
    const projector = new Projector(sink, toCanonical, {
      currentLeaf: () => manager.getLeafId(),
      reminders: this.#options.hostTools?.context === true,
      compactionNote: () => harness.compaction.takeNote(),
      saveCompletedWork: (turnId, durationMs) => {
        try {
          manager.appendCustomEntry(WORK_ENTRY, { turnId, durationMs });
          return true;
        } catch (error) {
          // Presentation metadata must not leave a completed turn running in the client.
          log(`could not save completed work: ${describeError(error)}`);
          return false;
        }
      },
      // StopFailure (T41): the turn ended with an error after Pi's retries.
      onFailure: (error, response) => {
        void hooks?.stopFailure(stopFailureType(response, error), error, lastText(response));
      },
    });
    opened.projector = projector;
    const delivering: PreparedInput[] = [];
    const queue = new InputQueue(
      sessionId,
      session,
      (items) => {
        sink.event('session/queueChanged', { items: [...items] });
      },
      (prepared) => {
        delivering.push(prepared);
      },
    );
    const hosted: HostedSession = {
      ...(mcp ? { mcp } : {}),
      isolatedAutomation,
      runtime,
      projector,
      memory,
      queue,
      batches,
      toCanonical,
      hooks,
      harness,
      skills,
      unsubscribe: () => undefined,
      prompts: new Map(),
      inputs: new Map(),
      preparing: new Map(),
      delivering,
      changingModel: false,
      closed: false,
      profileKind: kind,
      editFormat,
      ...(choice.harness === undefined ? {} : { modelHarness: choice.harness }),
      ...(extensions === undefined ? {} : { extensions }),
    };
    if (choice.harness !== undefined) log(describeHarness(choice.harness));
    hosted.unsubscribe = session.subscribe((event) => {
      this.#onEvent(sessionId, hosted, event);
    });
    try {
      // A turn the previous process left unfinished (it crashed or was killed) is closed like an
      // interrupted one; a conversation that ends with a response stays as it is.
      const recovered =
        recovering && tools.kind === 'core'
          ? await recoveredCalls(tools.bridge, sessionId, recoveryQueries(session, toCanonical))
          : undefined;
      const repair = repairInterruptedTurn(session, recovered);
      // Background subagents the previous process ran are over (T31).
      if (recovering) this.subagents.recover(session.sessionId, session.sessionManager, harness);
      if (repair.toolResults > 0 || repair.marker) {
        log(
          `closed a turn left unfinished: ${String(repair.toolResults)} interrupted tool result(s), marker ${String(repair.marker)}`,
        );
      }
      // Emits session_start: the MCP extension connects its servers now.
      await session.bindExtensions({
        onError: (error) => {
          log(`extension ${error.extensionPath} failed in ${error.event}: ${error.error}`);
        },
      });
    } catch (error) {
      hosted.unsubscribe();
      await runtime.dispose();
      throw error;
    }
    log(
      `opened in ${cwd} (trusted: ${String(trusted())}, model: ${session.model?.provider ?? '-'}/${session.model?.id ?? '-'})`,
    );
    this.#sessions.set(sessionId, hosted);
    return this.#opened(sessionId);
  }

  #onEvent(sessionId: string, hosted: HostedSession, event: AgentSessionEvent): void {
    this.#options.onPiEvent?.(sessionId, event);
    const { batches, queue, projector } = hosted;
    switch (event.type) {
      case 'message_end':
        if (event.message.role === 'assistant' && event.message.stopReason === 'toolUse') {
          batches.plan(
            event.message.content.flatMap((part) =>
              part.type === 'toolCall' ? [{ id: part.id, name: part.name }] : [],
            ),
          );
        }
        break;
      case 'tool_execution_end':
        batches.done(event.toolCallId);
        break;
      case 'agent_end':
        batches.clear();
        break;
      case 'queue_update':
        queue.reconcile(event.steering);
        break;
      case 'message_start':
        if (event.message.role === 'user') {
          this.#recordInput(hosted, contentText(event.message.content) ?? '');
        }
        break;
      case 'agent_settled':
        if (event.aborted) {
          const repair = repairInterruptedTurn(hosted.runtime.session);
          if (repair.toolResults > 0 || repair.marker) {
            this.#options.log(
              `[session ${sessionId}] interrupted turn closed: ${String(repair.toolResults)} interrupted tool result(s), marker ${String(repair.marker)}`,
            );
          }
        }
        break;
      default:
        break;
    }
    hosted.harness.observe(event);
    projector.handle(event);
    hosted.harness.onEvent(event);
    if (event.type === 'agent_settled') {
      queue.settle();
      hosted.delivering.length = 0;
    }
  }

  /**
   * Pi persists the user message at message_end. Record its turn before it, including what
   * the user wrote when the composed message has additional attachment or mention data.
   */
  #recordInput(hosted: HostedSession, text: string): void {
    const index = hosted.delivering.findIndex((prepared) => composedText(prepared) === text);
    if (index === -1) {
      return;
    }
    const [prepared] = hosted.delivering.splice(index, 1);
    if (prepared === undefined) return;
    const record = inputRecord(prepared);
    // A skill the user started with `/name`: its text comes back after a compaction (T37).
    if (prepared.input.command != null) {
      hosted.skills?.invokedByUser(prepared.input.command, prepared.input.text);
    }
    const turnId = hosted.projector.activeTurnId;
    const { session } = hosted.runtime;
    const from = hosted.turnFrom?.turnId === turnId ? hosted.turnFrom : undefined;
    session.sessionManager.appendCustomEntry(INPUT_ENTRY, {
      turnId,
      ...(from === undefined ? {} : { from: from.from }),
      ...record,
      ...(prepared.referenceContext ? { referenceContext: prepared.referenceContext } : {}),
    });
    if (record !== undefined) hosted.projector.useInput(record);
    // The turn starts where other branches start: the client shows the switcher (T28).
    if (
      from !== undefined &&
      turnId !== undefined &&
      this.#options.hostTools?.checkpoints === true &&
      startsAtFork(session.sessionManager, turnId)
    ) {
      this.#options
        .sinkFor(session.sessionId)
        .event('session/branches', { branches: branchPoints(session.sessionManager) });
    }
  }

  async #run(sessionId: string, hosted: HostedSession, turnId: string, job: Job): Promise<void> {
    let next: { readonly turnId: string; readonly job: Job } | undefined = { turnId, job };
    while (next !== undefined) {
      if (hosted.closed || hosted.projector.activeTurnId !== next.turnId) {
        return; // aborted or closed before it started
      }
      try {
        const { session } = hosted.runtime;
        if (this.#options.goals && (next.job.kind === 'goal' || next.job.kind === 'prompt'))
          exposeGoalTools(session, next.job.kind === 'goal' ? null : next.job.prepared.input.text);
        // Before an automatic compaction can append anything: a rewind continues from here.
        hosted.turnFrom = { turnId: next.turnId, from: session.sessionManager.getLeafId() };
        if (next.job.kind !== 'goal') await hosted.harness.compaction.prepare();
        // Earlier `Edit` calls of the branch may use another format: tell the model (ADR-0146).
        if (next.job.kind !== 'compact' && this.#options.tools.kind === 'core')
          noteEditFormat(session.sessionManager, hosted.harness.reminders, hosted.editFormat);
        // Which identity and strategy this run used (ADR-0147), for evaluations and diagnostics.
        const model = session.model;
        if (hosted.modelHarness !== undefined && model !== undefined)
          noteModelHarness(
            session.sessionManager,
            `${model.provider}/${model.id}`,
            hosted.modelHarness,
          );
        if (next.job.kind === 'compact') {
          session.sessionManager.appendCustomEntry(INPUT_ENTRY, {
            turnId: next.turnId,
            action: 'compact',
            from: hosted.turnFrom.from,
          });
          await session.compact(next.job.instructions);
        } else if (next.job.kind === 'goal') {
          const turn = next.turnId;
          session.sessionManager.appendCustomEntry(INPUT_ENTRY, {
            turnId: turn,
            action: 'goal',
            from: hosted.turnFrom.from,
          });
          await runGoal(session, next.job.params, async () => {
            await hosted.harness.compaction.prepare();
            return (await hosted.memory.prepare(turn)) && hosted.projector.activeTurnId === turn;
          });
        } else if (next.job.kind === 'wake') {
          session.sessionManager.appendCustomEntry(INPUT_ENTRY, {
            turnId: next.turnId,
            action: 'wake',
            from: hosted.turnFrom.from,
          });
          if (
            !(await hosted.memory.prepare(next.turnId)) ||
            hosted.projector.activeTurnId !== next.turnId
          )
            return;
          // The queued reminders start the run; Pi appends the message and runs the model.
          const message = hosted.harness.reminders.take();
          if (message !== undefined) {
            await session.sendCustomMessage(message, { triggerTurn: true });
          }
        } else {
          let { prepared } = next.job;
          this.#checkImageInput(hosted, prepared.input);
          // An interrupt while an external memory import awaits approval ends this turn
          // before Pi owns it. The abort handler publishes the interrupted outcome.
          if (
            !(await hosted.memory.prepare(next.turnId)) ||
            hosted.projector.activeTurnId !== next.turnId
          )
            return;
          const command = prepared.input.command;
          if (command?.fork) {
            const controller = new AbortController();
            hosted.delegation = controller;
            try {
              const host = await this.subagents.hostFor(sessionId, session.sessionManager.getCwd());
              controller.signal.throwIfAborted();
              const result = await runDelegation(
                host,
                command.fork,
                command.fork.sessionId,
                command.kind === 'builtIn'
                  ? (command.arguments ?? command.name)
                  : `/${command.name}`,
                composedText(prepared),
                controller.signal,
                prepared.images,
                command.kind === 'builtIn',
              );
              if (controller.signal.aborted || hosted.projector.activeTurnId !== next.turnId)
                return;
              prepared = {
                ...prepared,
                sections: '',
                images: [],
                input: { ...prepared.input, text: command.input + '\n\n' + result },
              };
            } finally {
              delete hosted.delegation;
            }
          }
          hosted.delivering.push(prepared);
          hosted.hooks?.addContext(prepared.hookContext);
          await session.prompt(composedText(prepared), {
            ...(prepared.images.length ? { images: [...prepared.images] } : {}),
            ...(prepared.referenceContext ? { expandPromptTemplates: false } : {}),
          });
        }
        hosted.projector.finishTurn(next.turnId, 'completed');
      } catch (error) {
        // A compaction whose summary failed was cancelled: its reason is the error.
        const reason =
          (next.job.kind === 'compact' ? hosted.harness.compaction.lastFailure : undefined) ??
          describeError(error);
        this.#options.log(`[session ${sessionId}] ${next.job.kind} failed: ${reason}`);
        hosted.projector.finishTurn(next.turnId, 'failed', reason);
      }
      next = this.#nextFollowUp(sessionId, hosted);
    }
    if (
      hosted.profileStale === true &&
      !hosted.closed &&
      hosted.projector.activeTurnId === undefined
    ) {
      // The preferences changed the model's Tool Profile during the turn (T29).
      await this.#reopen(sessionId, hosted).catch((error: unknown) => {
        this.#options.log(`[session ${sessionId}] reopen failed: ${describeError(error)}`);
      });
    }
  }

  /** Starts the first queued follow-up as the next turn, when the session is idle. */
  #nextFollowUp(
    sessionId: string,
    hosted: HostedSession,
  ): { turnId: string; job: Job } | undefined {
    if (hosted.closed || hosted.projector.activeTurnId !== undefined) {
      return undefined;
    }
    const entry = hosted.queue.takeFollowUp();
    if (entry === undefined) {
      return undefined;
    }
    this.#options.onPiEvent?.(sessionId, { control: 'takeFollowUp' });
    const turnId = `turn-${randomUUID()}`;
    this.#options.onPiEvent?.(sessionId, { control: 'beginTurn', turnId });
    this.#predictions.invalidate(hosted);
    hosted.projector.beginTurn(turnId);
    return { turnId, job: { kind: 'prompt', prepared: entry.prepared } };
  }

  #get(sessionId: string): HostedSession {
    const hosted = this.#sessions.get(sessionId);
    if (hosted === undefined) {
      throw new AhpError('sessionNotFound', `no open session ${sessionId}`, {
        details: { sessionId },
      });
    }
    return hosted;
  }
}

/** The text of a failed response, when it has some (StopFailure's `last_assistant_message`). */
function lastText(response: AssistantMessage | undefined): string | undefined {
  const text = response?.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  return text === undefined || text === '' ? undefined : text;
}

/** The context of an MCP prompt's expansion hooks before the submission's (T41). */
function joinContext(first: string | undefined, second: string | undefined): string | undefined {
  if (first === undefined) return second;
  return second === undefined ? first : `${first}\n\n${second}`;
}
