import { goalScope } from '../runtime/goal.js';
// Pi 1.5.2 calls tool_call after validating arguments and before any tool executes.
// A blocked call's reason is the error tool result in Pi's next model request.
import {
  DEFAULT_MAX_FRAME_BYTES,
  isPermissionMode,
  type PermissionMode,
  type PolicyRecoverParams,
  type PolicyRecoverResult,
  type RecoveryDecision,
  type ToolReview,
} from '@piarc/protocol';
import { uploadChunkEnd } from '../tools/core-io.js';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

import { recoveryDecision, recoveryText } from '../protocol/recovery.js';
import { describeError } from '../protocol/errors.js';
import { wellFormedJson } from '../protocol/well-formed.js';
import type { CoreBridge } from '../runtime/core-bridge.js';
import { isObject, parseReview } from '../runtime/items.js';
import { readPathCandidates, resolveToolPath } from '../tools/paths.js';
import { reminderMessage } from './reminders.js';
import { MEDIA_TOOLS, mediaRestriction, type MediaToolName } from './media-generation.js';
import { environmentNotice } from './prompts/environments.js';
import type { HookNote } from './hooks.js';

export const DECLINED_ENTRY = 'piarc.toolDeclined';

/** Branch entry recording the Auto mode reviewer's decision on a call (T46):
 * `{ toolCallId, verdict, reason, model, category? }`. */
export const REVIEW_ENTRY = 'piarc.autoReview';

interface ToolCall {
  tool: string;
  toolCallId: string;
  input: Record<string, unknown>;
  /** An MCP tool that asks the user on every call (T36). */
  requiresUserInteraction?: boolean;
  /** The session's effort level, for the hooks' `effort` (T38). */
  effort?: string;
}

/** Core's decision on a call: a refusal reason, or the hooks' additions to an allowed call. */
export interface Preflight {
  readonly recovery?: RecoveryDecision;
  /** Set when the call must not run. */
  readonly reason?: string;
  /** Arguments a hook gave the call instead (the whole object). */
  readonly updatedInput?: Record<string, unknown>;
  /** `PreToolUse` context for the model, delivered with the call's result. */
  readonly context?: string;
  /** A hook stops the agent after this call. */
  readonly stop?: { readonly reason?: string };
  /** Allowing the call switched the session's permission mode (T26). */
  readonly mode?: PermissionMode;
  /** The Auto mode reviewer decided the call (T46). */
  readonly review?: ToolReview;
}

/** The arguments Core and hooks see: file paths resolved against the session's cwd. */
export function preflightInput(
  tool: string,
  input: Record<string, unknown>,
  cwd: string,
): Record<string, unknown> {
  if (tool === 'NotebookEdit') {
    // Claude Code's parameter name (T42): resolved in place, as the tool resolves it.
    if (typeof input.notebook_path !== 'string') throw new Error('missing notebook path');
    return { ...input, notebook_path: resolveToolPath(input.notebook_path, cwd) };
  }
  if (!['Read', 'Edit', 'Write', 'Glob', 'Grep'].includes(tool)) return input;
  const requested = input.path ?? (tool === 'Glob' || tool === 'Grep' ? '.' : undefined);
  if (typeof requested !== 'string') throw new Error('missing file path');
  const resolved = resolveToolPath(requested, cwd);
  return {
    ...input,
    path: resolved,
    ...(tool === 'Read' ? { readPathCandidates: readPathCandidates(resolved) } : {}),
  };
}

function parseResult(value: unknown): Preflight | { allowed: true; result: Preflight } | undefined {
  if (
    !isObject(value) ||
    typeof value.allowed !== 'boolean' ||
    !(value.reason === undefined || value.reason === null || typeof value.reason === 'string') ||
    !(value.updatedInput === undefined || isObject(value.updatedInput)) ||
    !(value.context === undefined || typeof value.context === 'string') ||
    !(value.stop === undefined || isObject(value.stop)) ||
    !(value.mode === undefined || isPermissionMode(value.mode))
  ) {
    return undefined;
  }
  const stop = isObject(value.stop)
    ? typeof value.stop.reason === 'string'
      ? { reason: value.stop.reason }
      : {}
    : undefined;
  const review = parseReview(value.review);
  const extras: Preflight = {
    ...(isObject(value.updatedInput) ? { updatedInput: value.updatedInput } : {}),
    ...(typeof value.context === 'string' ? { context: value.context } : {}),
    ...(stop === undefined ? {} : { stop }),
    ...(isPermissionMode(value.mode) ? { mode: value.mode } : {}),
    ...(review === undefined ? {} : { review }),
  };
  if (value.allowed) return { allowed: true, result: extras };
  const recovery = recoveryDecision(value.recovery);
  const refusal =
    typeof value.reason === 'string' && value.reason.trim()
      ? value.reason
      : 'Core denied permission for this tool call.';
  return {
    ...extras,
    ...(recovery ? { recovery } : {}),
    reason: recovery ? `${refusal}\n${recoveryText(recovery)}` : refusal,
  };
}

/** Core's decision; any failure is a refusal. Only an explicit, well-formed allow lets the call run. */
export async function preflight(
  bridge: CoreBridge,
  sessionId: string,
  cwd: string,
  call: ToolCall,
  signal?: AbortSignal,
): Promise<Preflight> {
  let staging = false;
  try {
    const { tool, toolCallId } = call;
    const input = wellFormedJson(preflightInput(tool, call.input, cwd));
    const target = {
      sessionId,
      tool,
      toolCallId,
      ...(call.requiresUserInteraction === true ? { requiresUserInteraction: true } : {}),
      ...(call.effort === undefined ? {} : { effort: call.effort }),
    };
    let params: Record<string, unknown> = { ...target, input };
    const envelope = {
      jsonrpc: '2.0',
      id: Number.MAX_SAFE_INTEGER,
      method: 'policy/evaluate',
      params,
    };
    if (Buffer.byteLength(JSON.stringify(envelope)) >= DEFAULT_MAX_FRAME_BYTES) {
      staging = true;
      params = await stageInput(bridge, target, input, signal);
    }
    // Core sends policy/pending before preflight hooks or an approval, which stops the
    // transport deadline; a Core that never answers still times out.
    const result = await bridge.requestTyped('policy/evaluate', params, parseResult, {
      approval: { sessionId, toolCallId },
      ...(signal === undefined ? {} : { signal }),
    });
    return 'allowed' in result ? result.result : result;
  } catch (error) {
    if (staging) {
      // If a transfer failed before evaluate consumed it, release this call's chunks.
      try {
        await bridge.request('policy/cancel', { sessionId, toolCallId: call.toolCallId });
      } catch (cleanupError) {
        return {
          reason: `Permission denied: ${describeError(error)}. Could not cancel the preflight: ${describeError(cleanupError)}.`,
        };
      }
    }
    return {
      reason: `Permission denied: Core could not authorize this tool call (${describeError(error)}). Ask the user before retrying.`,
    };
  }
}

/** The reason to block, or undefined only after an explicit, well-formed allow. */
export async function refusal(
  bridge: CoreBridge,
  sessionId: string,
  cwd: string,
  call: ToolCall,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return (await preflight(bridge, sessionId, cwd, call, signal)).reason;
}

/** Write content crosses the wire raw, so JSON escaping does not reduce its 64 MiB limit. */
async function stageInput(
  bridge: CoreBridge,
  target: { sessionId: string; tool: string; toolCallId: string },
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const { content, ...other } = input;
  const write = target.tool === 'Write';
  if (write && typeof content !== 'string') throw new Error('Missing Write content');
  const text = write && typeof content === 'string' ? content : JSON.stringify(input);
  let offset = 0;
  for (let start = 0; start < text.length;) {
    const end = uploadChunkEnd(text, start);
    const chunk = text.slice(start, end);
    await bridge.requestTyped(
      'policy/inputChunk',
      { ...target, offset, text: chunk },
      (reply) => (isObject(reply) ? true : undefined),
      signal === undefined ? {} : { signal },
    );
    offset += Buffer.byteLength(chunk);
    start = end;
  }
  return { ...target, input: write ? other : {}, stagedInputBytes: offset };
}

/**
 * The model-visible tool names to declare, given the active ones, the ones this gate removed
 * earlier and the canonical names Core denies as a whole. Returns undefined when nothing changes.
 */
export function nextActiveTools(
  active: readonly string[],
  removed: Set<string>,
  denied: ReadonlySet<string>,
  canonical: (tool: string) => string,
): string[] | undefined {
  const next = new Set(active);
  let changed = false;
  for (const name of [...removed]) {
    if (!denied.has(canonical(name))) {
      removed.delete(name);
      next.add(name);
      changed = true;
    }
  }
  for (const name of active) {
    if (denied.has(canonical(name))) {
      next.delete(name);
      removed.add(name);
      changed = true;
    }
  }
  return changed ? [...next] : undefined;
}

/** Read a delivery observation from its owner. This never starts a tool. */
export async function recoverCall(
  bridge: CoreBridge,
  sessionId: string,
  query: Omit<PolicyRecoverParams, 'sessionId'>,
): Promise<PolicyRecoverResult> {
  return bridge.requestTyped('policy/recover', { sessionId, ...query }, (value) => {
    if (!isObject(value) || (value.reason != null && typeof value.reason !== 'string'))
      return undefined;
    const recovery = recoveryDecision(value.recovery);
    return {
      ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
      ...(recovery ? { recovery } : {}),
    };
  });
}

/** Ask only about the current branch's missing results. */
export async function recoveredCalls(
  bridge: CoreBridge,
  sessionId: string,
  queries: readonly Omit<PolicyRecoverParams, 'sessionId'>[],
): Promise<Map<string, PolicyRecoverResult>> {
  const observations = new Map<string, PolicyRecoverResult>();
  for (const query of queries) {
    const result = await recoverCall(bridge, sessionId, query);
    if (result.reason || result.recovery) observations.set(query.toolCallId, result);
  }
  return observations;
}

/** The same gate covers PiArc, MCP and project tools. `onMode` hears the mode an allowed
 * call switched to (EnterPlanMode, an approved plan) before the call runs. */
export function policyGate(
  bridge: CoreBridge,
  sessionId: string,
  canonical: (tool: string) => string,
  markDeclined: (id: string) => void,
  log: (line: string) => void = () => undefined,
  hookNotes?: Map<string, HookNote>,
  onMode?: (mode: PermissionMode) => void,
  requiresUserInteraction?: (tool: string) => boolean,
  effort?: () => string | undefined,
  markReviewed?: (id: string, review: ToolReview) => void,
): ExtensionFactory {
  return (pi) => {
    // A deny rule without a specifier removes the tool from the model's list (architecture
    // section 6.2.2). Asked before every run, so rule edits apply to the next request.
    const deniedCalls = new Map<string, RecoveryDecision>();
    const stopped = new Set<string>();
    pi.on('before_agent_start', () => {
      stopped.clear();
      deniedCalls.clear();
    });
    pi.on('turn_end', (event, ctx) => {
      for (const result of event.toolResults) {
        const internal =
          ['Read', 'Bash', 'PowerShell'].includes(canonical(result.toolName)) &&
          isObject(result.details)
            ? recoveryDecision(result.details.recovery)
            : undefined;
        const decision = deniedCalls.get(result.toolCallId) ?? internal;
        deniedCalls.delete(result.toolCallId);
        if (
          !decision ||
          !['noProgress', 'userDenied', 'receiptLost', 'recordedAttempt'].includes(decision.reason)
        )
          continue;
        const key = decision.inputId ?? decision.attemptId;
        if (!key) continue;
        if (stopped.has(key)) {
          ctx.abort();
          return;
        }
        if (stopped.size >= 64) {
          const oldest = stopped.values().next();
          if (!oldest.done) stopped.delete(oldest.value);
        }
        stopped.add(key);
      }
    });
    const removed = new Set<string>();
    let environmentRegistered = false;
    let computerRegistered = false;
    const registeredMedia = new Map<MediaToolName, string>();
    let environmentContext: string | undefined;
    let mediaContext: string | undefined;
    // This selection belongs to this run only. Rebuild it on resume or change,
    // without persisting old availability or resource details in the conversation.
    pi.on('context', ({ messages }) => {
      if (!environmentContext && !mediaContext) return;
      const user = messages.findLastIndex((message) => message.role === 'user');
      const entry = {
        role: 'custom' as const,
        timestamp: Date.now(),
        ...reminderMessage([
          ...(environmentContext
            ? [
                {
                  key: 'environment:selection',
                  type: 'inputReferences' as const,
                  source: 'session environment',
                  text: environmentContext,
                },
              ]
            : []),
          ...(mediaContext
            ? [
                {
                  key: 'media:availability',
                  type: 'inputReferences' as const,
                  source: 'media settings',
                  text: mediaContext,
                },
              ]
            : []),
        ]),
      };
      return { messages: [...messages.slice(0, user + 1), entry, ...messages.slice(user + 1)] };
    });
    pi.on('before_agent_start', async (_event, ctx) => {
      environmentContext = undefined;
      mediaContext = undefined;
      const active = pi.getActiveTools();
      const names = [...new Set([...active, ...removed])];
      try {
        const result = await bridge.requestTyped(
          'policy/tools',
          {
            sessionId,
            tools: names.map(canonical),
            ...(ctx.model?.provider ? { chatProvider: ctx.model.provider } : {}),
          },
          (value) =>
            isObject(value) &&
            Array.isArray(value.denied) &&
            value.denied.every((t) => typeof t === 'string')
              ? {
                  denied: new Set<string>(value.denied),
                  environment: value.environmentAvailable === true,
                  selection:
                    typeof value.selectedEnvironment === 'string'
                      ? value.selectedEnvironment
                      : undefined,
                  computer: value.computerAvailable === true,
                  restriction: mediaRestriction(value.mediaRestriction),
                  sources: isObject(value.mediaSources) ? value.mediaSources : {},
                  media: MEDIA_TOOLS.filter(
                    (name) => Array.isArray(value.mediaTools) && value.mediaTools.includes(name),
                  ),
                }
              : undefined,
        );
        mediaContext = result.restriction;
        for (const name of result.media) {
          const source = typeof result.sources[name] === 'string' ? result.sources[name] : '';
          if (registeredMedia.get(name) !== source) {
            const { mediaTool } = await import('./media-generation.js');
            pi.registerTool(mediaTool(name, bridge, sessionId, source));
            registeredMedia.set(name, source);
          }
        }
        if (result.environment && !environmentRegistered) {
          const { environmentTool } = await import('./environments.js');
          pi.registerTool(environmentTool(bridge, sessionId));
          environmentRegistered = true;
        }
        if (result.computer && !computerRegistered) {
          const { computerTool } = await import('./computer.js');
          pi.registerTool(computerTool(bridge, sessionId));
          computerRegistered = true;
        }
        const original = nextActiveTools(active, removed, result.denied, canonical) ?? active;
        const next = original.filter(
          (t) =>
            !MEDIA_TOOLS.some((name) => name === t) &&
            (!environmentRegistered || t !== 'Environment') &&
            (!computerRegistered || t !== 'Computer'),
        );
        next.push(...result.media.filter((name) => !result.denied.has(name)));
        if (result.computer && !result.denied.has('Computer')) next.push('Computer');
        if (result.environment && !result.denied.has('Environment')) next.push('Environment');
        if (next.length !== active.length || next.some((v, i) => active[i] !== v))
          pi.setActiveTools(next);
        if (result.selection)
          environmentContext = environmentNotice(result.selection, next.includes('Environment'));
      } catch (error) {
        if (environmentRegistered || computerRegistered || registeredMedia.size > 0)
          pi.setActiveTools(
            active.filter(
              (t) =>
                !MEDIA_TOOLS.some((name) => name === t) &&
                (!environmentRegistered || t !== 'Environment') &&
                (!computerRegistered || t !== 'Computer'),
            ),
          );
        log(`policy/tools failed: ${describeError(error)}`);
      }
      return undefined;
    });
    pi.on('tool_call', async (event, ctx) => {
      const goal = goalScope(sessionId);
      if (goal) {
        const allowed = await bridge.request('goal/request', {
          caller: sessionId,
          ticket: goal.params.ticket,
          requestId: event.toolCallId,
          reserved: 0,
          tool: canonical(event.toolName),
        });
        if (allowed !== true)
          return {
            block: true,
            reason: 'The current goal cannot authorize another tool operation.',
          };
      }
      const level = effort?.();
      const decided = await preflight(
        bridge,
        sessionId,
        ctx.cwd,
        {
          tool: canonical(event.toolName),
          toolCallId: event.toolCallId,
          input: event.input,
          ...(requiresUserInteraction?.(event.toolName) === true
            ? { requiresUserInteraction: true }
            : {}),
          ...(level === undefined ? {} : { effort: level }),
        },
        ctx.signal,
      );
      if (decided.context !== undefined || decided.stop !== undefined) {
        hookNotes?.set(event.toolCallId, {
          ...(decided.context === undefined ? {} : { context: decided.context }),
          ...(decided.stop === undefined ? {} : { stop: decided.stop }),
        });
      }
      if (decided.review !== undefined && !ctx.signal?.aborted) {
        // The reviewer's decision shows on the call's item, live and in the history (T46).
        markReviewed?.(event.toolCallId, decided.review);
        pi.appendEntry(REVIEW_ENTRY, { toolCallId: event.toolCallId, ...decided.review });
      }
      if (decided.recovery) deniedCalls.set(event.toolCallId, decided.recovery);
      const { reason } = decided;
      if (reason === undefined) {
        if (decided.mode !== undefined) onMode?.(decided.mode);
        if (decided.updatedInput !== undefined) {
          // Pi 1.5.2 runs the tool with event.input as mutated here (no re-validation).
          const input = event.input as Record<string, unknown>;
          for (const key of Object.keys(input)) Reflect.deleteProperty(input, key);
          Object.assign(input, decided.updatedInput);
        }
        return;
      }
      if (decided.stop !== undefined) ctx.abort();
      if (!ctx.signal?.aborted) {
        markDeclined(event.toolCallId);
        pi.appendEntry(DECLINED_ENTRY, { toolCallId: event.toolCallId });
      }
      return { block: true, reason };
    });
  };
}
