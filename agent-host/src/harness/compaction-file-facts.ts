import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  sessionEntryToContextMessages,
  type BranchSummaryEntry,
  type CompactionEntry,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import type { ToolResultMessage } from '@earendil-works/pi-ai';

import { isObject, resultDiff } from '../runtime/items.js';
import { mutationKey, resolveToolPath } from '../tools/paths.js';

type SummaryEntry = BranchSummaryEntry | CompactionEntry;
type Canonical = (tool: string) => string;
type FileTool = 'Read' | 'Write' | 'Edit';

export interface FileFacts {
  readonly fileFactsVersion: 1;
  readonly readFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly incompleteFileHistory?: true;
}

function paths(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

export function recordedFileFacts(entry: SummaryEntry): FileFacts | undefined {
  const details = entry.details;
  if (!isObject(details) || details.fileFactsVersion !== 1) return undefined;
  if (!Array.isArray(details.readFiles) || !Array.isArray(details.modifiedFiles)) return undefined;
  return {
    fileFactsVersion: 1,
    readFiles: paths(details.readFiles),
    modifiedFiles: paths(details.modifiedFiles),
    ...(details.incompleteFileHistory === true ? { incompleteFileHistory: true } : {}),
  };
}

function fileTool(name: string): FileTool | undefined {
  return name === 'Read' || name === 'Write' || name === 'Edit' ? name : undefined;
}

function resultSucceeded(error: unknown): boolean | undefined {
  return typeof error === 'boolean' ? !error : undefined;
}

function operationPath(
  result: ToolResultMessage,
  requested: string,
  cwd: string,
): string | undefined {
  const details: unknown = result.details;
  if (
    isObject(details) &&
    typeof details.fileOperationPath === 'string' &&
    details.fileOperationPath
  ) {
    return details.fileOperationPath;
  }
  // Older successful mutations may carry Core's actual target, including a hook's rewrite.
  const actual = resultDiff(details)?.path;
  if (actual === undefined || actual === requested) return actual;
  try {
    if (
      mutationKey(resolveToolPath(actual, cwd)) === mutationKey(resolveToolPath(requested, cwd))
    ) {
      return requested;
    }
  } catch {
    // An invalid old argument cannot override the path reported by Core.
  }
  return actual;
}

/** Pair receipts within each assistant tool batch on this branch. A cut owns the calls in
 * its range, even when a matching receipt is on the kept side of the cut. */
function collect(
  branch: readonly SessionEntry[],
  scoped: ReadonlySet<SessionEntry>,
  canonical: Canonical,
  cwd: string,
): FileFacts {
  const found: { tool: FileTool; path: string }[] = [];
  const pending = new Map<string, { tool: FileTool; path: string; inScope: boolean } | null>();
  let incomplete = false;
  const closeBatch = () => {
    incomplete ||= [...pending.values()].some((call) => call?.inScope);
    pending.clear();
  };
  for (const entry of branch) {
    if (entry.type !== 'message') continue;
    const inScope = scoped.has(entry);
    const message = entry.message;
    if (message.role === 'user') closeBatch();
    if (message.role === 'assistant') {
      closeBatch();
      if (message.stopReason !== 'toolUse' || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type !== 'toolCall') continue;
        const tool = fileTool(canonical(part.name));
        const path = isObject(part.arguments) ? part.arguments.path : undefined;
        if (tool !== undefined && typeof path === 'string' && path.length > 0) {
          if (pending.has(part.id)) {
            incomplete ||= inScope;
            pending.set(part.id, null);
          } else {
            pending.set(part.id, { tool, path, inScope });
          }
        }
      }
    }
    if (message.role === 'toolResult') {
      const tool = fileTool(canonical(message.toolName));
      if (tool === undefined) continue;
      const call = pending.get(message.toolCallId);
      if (call?.tool !== tool) {
        incomplete ||= inScope;
        continue;
      }
      pending.delete(message.toolCallId);
      if (!call.inScope) continue;
      const succeeded = resultSucceeded(message.isError);
      if (succeeded) {
        const confirmed = operationPath(message, call.path, cwd);
        if (confirmed === undefined) incomplete = true;
        else found.push({ tool, path: confirmed });
      } else if (succeeded === undefined) incomplete = true;
    }
  }
  closeBatch();
  return mergeFacts({
    fileFactsVersion: 1,
    readFiles: found.filter(({ tool }) => tool === 'Read').map(({ path }) => path),
    modifiedFiles: found.filter(({ tool }) => tool !== 'Read').map(({ path }) => path),
    ...(incomplete ? { incompleteFileHistory: true } : {}),
  });
}

function mergeFacts(...facts: readonly FileFacts[]): FileFacts {
  const modified = new Set(facts.flatMap((part) => part.modifiedFiles));
  const read = new Set(facts.flatMap((part) => part.readFiles));
  return {
    fileFactsVersion: 1,
    readFiles: [...read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
    ...(facts.some((part) => part.incompleteFileHistory) ? { incompleteFileHistory: true } : {}),
  };
}

function isSummary(entry: SessionEntry): entry is SummaryEntry {
  return entry.type === 'compaction' || entry.type === 'branch_summary';
}

/** Rebuild legacy compaction details from that branch's raw prefix. A legacy branch summary
 * has no paired receipts on this path. Leave its text available as historical context. */
export function priorFileFacts(
  entry: SummaryEntry,
  branch: readonly SessionEntry[],
  canonical: Canonical,
  cwd: string,
): FileFacts {
  const recorded = recordedFileFacts(entry);
  if (recorded !== undefined) return recorded;
  const cut =
    entry.type === 'compaction'
      ? branch.findIndex((item) => item.id === entry.firstKeptEntryId)
      : -1;
  if (cut <= 0 || cut >= branch.indexOf(entry)) {
    return { fileFactsVersion: 1, readFiles: [], modifiedFiles: [], incompleteFileHistory: true };
  }
  const prefix = branch.slice(0, cut);
  const facts = mergeFacts(
    collect(branch, new Set(prefix), canonical, cwd),
    ...prefix
      .filter((item) => item.type === 'branch_summary')
      .map((item) => priorFileFacts(item, branch, canonical, cwd)),
  );
  const legacy = isObject(entry.details) ? entry.details : {};
  const read = new Set([...facts.readFiles, ...facts.modifiedFiles]);
  const modified = new Set(facts.modifiedFiles);
  return paths(legacy.readFiles).every((path) => read.has(path)) &&
    paths(legacy.modifiedFiles).every((path) => modified.has(path))
    ? facts
    : { ...facts, incompleteFileHistory: true };
}

export function compactedFileFacts(
  branch: readonly SessionEntry[],
  firstKeptEntryId: string,
  canonical: Canonical,
  cwd: string,
): FileFacts {
  const previous = branch.findLast((entry) => entry.type === 'compaction');
  const earlierCut =
    previous === undefined ? 0 : branch.findIndex((item) => item.id === previous.firstKeptEntryId);
  const from =
    earlierCut >= 0 || previous === undefined ? earlierCut : branch.indexOf(previous) + 1;
  const to = branch.findIndex((item) => item.id === firstKeptEntryId);
  const prefix = to < from ? [] : branch.slice(from, to);
  const prior = previous === undefined ? [] : [priorFileFacts(previous, branch, canonical, cwd)];
  return mergeFacts(
    ...prior,
    collect(branch, new Set(prefix), canonical, cwd),
    ...prefix
      .filter((entry) => entry.type === 'branch_summary')
      .map((entry) => priorFileFacts(entry, branch, canonical, cwd)),
  );
}

function summaryKey(message: AgentMessage): string | undefined {
  if (message.role === 'branchSummary') {
    return JSON.stringify([message.role, message.timestamp, message.fromId, message.summary]);
  }
  if (message.role === 'compactionSummary') {
    return JSON.stringify([message.role, message.timestamp, message.tokensBefore, message.summary]);
  }
  return undefined;
}

function summarySources(entries: readonly SessionEntry[]): Map<string, SummaryEntry> {
  const sources = new Map<string, SummaryEntry>();
  for (const entry of entries) {
    if (!isSummary(entry)) continue;
    for (const message of sessionEntryToContextMessages(entry)) {
      const key = summaryKey(message);
      if (key !== undefined) sources.set(key, entry);
    }
  }
  return sources;
}

export function branchFileFacts(
  branch: readonly SessionEntry[],
  entries: readonly SessionEntry[],
  messages: readonly AgentMessage[],
  canonical: Canonical,
  cwd: string,
): FileFacts {
  const included = new Set(messages);
  const scope = new Set(
    entries.filter(
      (entry) =>
        entry.type === 'message' &&
        (included.has(entry.message) || entry.message.role === 'toolResult'),
    ),
  );
  const sources = summarySources(entries);
  const previous = messages.flatMap((message) => {
    const key = summaryKey(message);
    const entry = key === undefined ? undefined : sources.get(key);
    if (entry?.type === 'compaction' && entries[0] !== branch[0]) return [];
    return entry === undefined ? [] : [priorFileFacts(entry, branch, canonical, cwd)];
  });
  return mergeFacts(collect(branch, scope, canonical, cwd), ...previous);
}

export function legacySummaryMessages(
  messages: readonly AgentMessage[],
  branch: readonly SessionEntry[],
  annotate: (entry: SummaryEntry) => string,
): AgentMessage[] | undefined {
  if (
    !messages.some(
      (message) => message.role === 'branchSummary' || message.role === 'compactionSummary',
    )
  )
    return undefined;
  const sources = summarySources(branch);
  const annotated = messages.map((message) => {
    if (message.role !== 'branchSummary' && message.role !== 'compactionSummary') return message;
    const key = summaryKey(message);
    const entry = key === undefined ? undefined : sources.get(key);
    if (entry === undefined || recordedFileFacts(entry) !== undefined) return message;
    return { ...message, summary: annotate(entry) };
  });
  return annotated.some((message, index) => message !== messages[index]) ? annotated : undefined;
}
