import { goalNotice } from '../harness/prompts/goals.js';
// The Pi runtime of one session: settings, resources, tools and the Harness Kit extensions,
// for a main session (`SessionRegistry.#open`) and a subagent's child session
// (`runtime/subagents.ts`). Split out of the registry (T31, file length).
import type { Api, Model } from '@earendil-works/pi-ai';
import type { EditFormat, ToolReview } from '@piarc/protocol';
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  SettingsManager,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  type SessionManager,
} from '@earendil-works/pi-coding-agent';

import { IDENTITY } from '../harness/prompts/system.js';
import { policyGate } from '../harness/policy.js';
import type { SessionHarness } from '../harness/session-harness.js';
import type { SessionHooks } from '../harness/hooks.js';
import { goalTools } from '../harness/goals.js';
import { goalScope, meterGoalRequests } from './goal.js';
import { automationCreateTool, automationTool } from '../harness/automation.js';
import type { SessionMemory } from '../harness/session-memory.js';
import { hidingOthers, toolGate } from '../harness/subagents/tool-filter.js';
import { selectedInputContext } from './selected-input-context.js';
import { interruptedContext } from '../harness/interruption.js';
import { malformedCallsExtension } from '../harness/malformed-calls.js';
import { takeOverProjectTrust, type TrustTakeover } from '../harness/project-trust.js';
import type { ToolBatches } from '../harness/tool-batches.js';
import type { McpSession } from '../mcp/session.js';
import { createToolResultBudget, TOOL_RESULT_LIMITS } from '../harness/tool-results.js';
import { toolOptions } from '../tools/index.js';
import type { ToolProfile } from '../tools/profile.js';
import { withoutPiPackages } from './pi-settings.js';
import { onlyConservative, scheduled, shellsFor } from './session-helpers.js';
import { PI_NATIVE_TOOLS, type RegistryOptions } from './session-types.js';

export interface RuntimeSpec {
  readonly options: RegistryOptions;
  readonly manager: SessionManager;
  readonly cwd: string;
  readonly profile: ToolProfile;
  readonly conservative: boolean;
  /** The `Edit` tool's input format (ADR-0146). */
  readonly editFormat?: EditFormat;
  readonly canonical: (tool: string) => string;
  readonly batches: ToolBatches;
  readonly harness: SessionHarness;
  readonly memory: SessionMemory;
  readonly hooks: SessionHooks | undefined;
  /** The session's part of the workspace MCP pool (T36): PiArc's MCP extension. */
  readonly mcp: McpSession | undefined;
  /** The model to start on; Pi's choice (the branch's, else its default) when absent. */
  readonly model: Model<Api> | undefined;
  /** A refused call (its item shows `declined`). */
  readonly declined: (toolCallId: string) => void;
  /** The Auto mode reviewer decided a call (T46): its item shows the decision. */
  readonly reviewed?: (toolCallId: string, review: ToolReview) => void;
  readonly log: (line: string) => void;
  /** Canonical tools allowed to this child. Its declarations, gate and reminders share this set. */
  readonly childTools?: ReadonlySet<string>;
  /** The extension packages' Pi extension entries to load (T40). */
  readonly extensions?: readonly string[];
}

/** Creates the Pi runtime of `spec`; `trust()` answers whether the project was trusted. */
export async function createSessionRuntime(
  spec: RuntimeSpec,
): Promise<{ runtime: AgentSessionRuntime; trusted: () => boolean }> {
  const { options, harness, memory, hooks, canonical, batches, profile } = spec;
  const { tools, workspace } = options;
  let trust: TrustTakeover | undefined;
  const factory: CreateAgentSessionRuntimeFactory = async (target) => {
    // In-memory overrides (no silent provider retries, the compaction threshold) are
    // applied by `harness.compaction` once the session exists and before every run.
    // Pi never installs the packages its own settings name (THR-03, `pi-settings.ts`).
    const settingsManager = withoutPiPackages(
      SettingsManager.create(target.cwd, target.agentDir, { projectTrusted: false }),
    );
    const sessionId = target.sessionManager.getSessionId();
    const parentGoal = spec.childTools ? goalScope(sessionId) : undefined;
    if (parentGoal)
      harness.reminders.enqueue('goal:' + parentGoal.params.ticket.goalId, {
        type: 'goal',
        source: parentGoal.params.ticket.goalId,
        text: goalNotice(parentGoal.params),
      });
    const io = tools.kind === 'core' ? tools.ioFor(sessionId) : undefined;
    // Which command tools the session gets depends on the shells Core found (T17).
    let sessionTools =
      tools.kind === 'core' && io !== undefined
        ? scheduled(
            onlyConservative(
              toolOptions(
                io,
                profile,
                await shellsFor(io, options.log),
                settingsManager.getImageAutoResize(),
                options.memoryBridge ? memory.searched : undefined,
                [
                  ...harness.tools(),
                  ...(options.goals
                    ? goalTools(tools.bridge, sessionId).filter(
                        (tool) => !spec.childTools || tool.name === 'GoalGet',
                      )
                    : []),
                  ...(options.automations && !spec.childTools
                    ? [
                        automationCreateTool(tools.bridge, sessionId),
                        automationTool(tools.bridge, sessionId),
                      ]
                    : []),
                ],
                options.workspaceCapabilities,
                options.workspacePreparation,
                options.checkoutNodePreparation,
                options.projectToolchains,
                spec.editFormat,
              ),
              spec.conservative,
              canonical,
            ),
            batches,
          )
        : { tools: PI_NATIVE_TOOLS };
    const { childTools } = spec;
    if (childTools !== undefined && 'customTools' in sessionTools) {
      sessionTools = {
        ...sessionTools,
        customTools: sessionTools.customTools.map((tool) =>
          hidingOthers(tool, childTools, canonical),
        ),
      };
    }
    // Long tool results go to the session's temporary directory (Harness Kit).
    const budget =
      io === undefined
        ? []
        : [
            createToolResultBudget({
              io,
              isExempt: (tool) => canonical(tool) === 'Read',
              limits: options.toolResultLimits ?? TOOL_RESULT_LIMITS,
            }),
          ];
    // Project-level Pi resources (`.pi/settings.json`, `.pi/mcp.json`, extensions) load
    // only for directories Core trusts: nothing project-level is read until the takeover
    // hook has Core's answer.
    trust = takeOverProjectTrust(target.cwd, options.isTrusted);
    const services = await createAgentSessionServices({
      cwd: target.cwd,
      agentDir: target.agentDir,
      modelRuntime: workspace.modelRuntime,
      settingsManager,
      resourceLoaderReloadOptions: trust.reloadOptions,
      resourceLoaderOptions: {
        // PiArc assembles project context itself (T22); skills and prompt templates come
        // from Core (T37, ADR-0054): Pi neither lists them nor expands `/skill:` or templates.
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        // Packages' Pi extensions (T40): the entries Core confirmed, as plain files.
        ...(spec.extensions === undefined || spec.extensions.length === 0
          ? {}
          : { additionalExtensionPaths: [...spec.extensions] }),
        systemPromptOverride: () => IDENTITY,
        appendSystemPromptOverride: () => [],
        extensionFactories: [
          // PiArc's MCP extension replaces Pi's (T36): first, so its tools are registered
          // before the gates prune them and its servers' notes are ready for the system prompt.
          ...(spec.mcp === undefined ? [] : [spec.mcp.extension]),
          ...(childTools === undefined ? [] : [toolGate(childTools, canonical)]),
          ...(tools.kind === 'core'
            ? [
                policyGate(
                  tools.bridge,
                  sessionId,
                  canonical,
                  spec.declined,
                  spec.log,
                  hooks?.notes,
                  (mode) => {
                    harness.recordMode(mode);
                  },
                  (tool) => spec.mcp?.requiresUserInteraction(tool) === true,
                  () => harness.effort(),
                  spec.reviewed,
                ),
              ]
            : []),
          ...budget,
          // After the budget: hooks see (and may replace) what the model would read.
          ...(hooks === undefined ? [] : [hooks.extension]),
          interruptedContext,
          // After the interruption filter: what remains is replayed in a provider-safe form.
          malformedCallsExtension(spec.log),
          selectedInputContext,
          memory.extension,
          ...(tools.kind === 'core' ? harness.extensions(childTools) : []),
        ],
        // Extension tools (MCP, project extensions) run under the same batches.
        extensionsOverride: (result) => batches.wrapExtensions(result),
      },
    });
    const result = await createAgentSessionFromServices({
      services,
      sessionManager: target.sessionManager,
      ...sessionTools,
      ...(target.sessionStartEvent === undefined
        ? {}
        : { sessionStartEvent: target.sessionStartEvent }),
      ...(spec.model === undefined ? {} : { model: spec.model }),
    });
    if (options.goals && tools.kind === 'core') meterGoalRequests(result.session, tools.bridge);
    return { ...result, services, diagnostics: services.diagnostics };
  };
  const runtime = await createAgentSessionRuntime(factory, {
    cwd: spec.cwd,
    agentDir: workspace.agentDir,
    sessionManager: spec.manager,
  });
  return { runtime, trusted: () => trust?.trusted() ?? false };
}
