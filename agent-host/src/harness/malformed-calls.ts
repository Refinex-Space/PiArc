// Harness Kit: tool calls a model emitted in a shape no provider accepts back (model harness,
// ADR-0147). Some models occasionally return a tool call with an empty name, a whole script or a
// NUL-separated command line as the name, or no call id (reported for GLM 5.x behind several
// gateways, oh-my-pi issue 3458). Pi 1.5.2 answers such a call with a "not found" error result
// and keeps both in the session file; every later request then replays them, and providers that
// validate tool names or ids reject the request, so one bad response would end the session.
//
// Before each request this rewrites only the copy sent to the provider: a malformed name becomes
// `INVALID_TOOL_NAME` (its result keeps saying the call was not run), a missing id gets a stable
// replacement shared with the call's result. The session file keeps what the model sent. Names
// that are merely unusual (dots, non-ASCII letters from MCP servers) are left alone: only names
// no tool can have are rewritten.
import { createHash } from 'node:crypto';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

/** The name a malformed tool call is replayed under. */
export const INVALID_TOOL_NAME = 'invalid_tool_name';

/** Longest tool name replayed as it is (the strictest provider limit, 64). */
export const MAX_TOOL_NAME = 64;

/** Whether `name` cannot be any tool's name: empty, too long, or with spaces or controls. */
export function malformedToolName(name: unknown): boolean {
  if (typeof name !== 'string') return true;
  // eslint-disable-next-line no-control-regex -- NUL-separated command lines are the case at hand
  return name.trim() === '' || name.length > MAX_TOOL_NAME || /[\s\u0000-\u001f\u007f]/u.test(name);
}

function missingId(id: unknown): boolean {
  return typeof id !== 'string' || id.trim() === '';
}

function stableId(messageIndex: number, callIndex: number, seed: string): string {
  const hash = createHash('sha256')
    .update(`${String(messageIndex)}:${String(callIndex)}:${seed}`)
    .digest('hex');
  return `call_piarc_${hash.slice(0, 16)}`;
}

/** What `repairCalls` changed. */
export interface CallRepair {
  readonly messages: AgentMessage[];
  readonly names: number;
  readonly ids: number;
}

/**
 * `messages` with malformed tool names and missing call ids replaced; `undefined` when nothing
 * needed it. A result answers the call with the same id; results of a call without an id are
 * matched in order with the calls of the response before them that had none.
 */
export function repairCalls(messages: readonly AgentMessage[]): CallRepair | undefined {
  let names = 0;
  let ids = 0;
  const out: AgentMessage[] = [];
  // Renamed calls by id, and replacement ids waiting for their results, in response order.
  const renamed = new Set<string>();
  let pendingIds: string[] = [];
  messages.forEach((message, index) => {
    if (message.role === 'assistant') {
      pendingIds = [];
      const content = message.content.map((block, callIndex) => {
        if (block.type !== 'toolCall') return block;
        let call = block;
        if (missingId(call.id)) {
          const id = stableId(index, callIndex, call.name);
          pendingIds.push(id);
          call = { ...call, id };
          ids += 1;
        }
        if (malformedToolName(call.name)) {
          renamed.add(call.id);
          call = { ...call, name: INVALID_TOOL_NAME };
          names += 1;
        }
        return call;
      });
      const changed = content.some((block, i) => block !== message.content[i]);
      out.push(changed ? { ...message, content } : message);
      return;
    }
    if (message.role === 'toolResult') {
      let result = message;
      if (missingId(result.toolCallId) && pendingIds.length > 0) {
        result = { ...result, toolCallId: pendingIds.shift() ?? result.toolCallId };
      }
      if (renamed.has(result.toolCallId) || malformedToolName(result.toolName)) {
        result = { ...result, toolName: INVALID_TOOL_NAME };
      }
      out.push(result);
      return;
    }
    out.push(message);
  });
  return names === 0 && ids === 0 ? undefined : { messages: out, names, ids };
}

/** The extension: rewrites the request copy, logging how many calls it repaired. */
export function malformedCallsExtension(log: (line: string) => void): ExtensionFactory {
  return (pi) => {
    // Every request replays the same history: log when the count changes, not per request.
    let logged = '';
    pi.on('context', ({ messages }) => {
      const repair = repairCalls(messages);
      if (repair === undefined) return undefined;
      const counts = `${String(repair.names)}/${String(repair.ids)}`;
      if (counts !== logged) {
        logged = counts;
        log(
          `model harness: replaying ${String(repair.names)} malformed tool name(s) and ${String(repair.ids)} missing call id(s) in a provider-safe form`,
        );
      }
      return { messages: repair.messages };
    });
  };
}
