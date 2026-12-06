// What a tool group's summary says (architecture section 8.2: verb + object + lines added and
// removed): the calls counted by what they do, the single call's object named, and the file
// changes' line counts summed. Pure functions over Core's items; the row turns them into text.
import type { Item, ItemStatus } from '@piarc/protocol';

import { revealBidi } from '../reveal.js';
import type { MessageId } from '../../../shared/i18n/index.js';

export type ToolVerb =
  | 'skill'
  | 'command'
  | 'read'
  | 'search'
  | 'find'
  | 'edit'
  | 'fetch'
  | 'web'
  | 'browser'
  | 'mcp'
  | 'agent'
  | 'memorySave'
  | 'memoryRead'
  | 'memoryIndex'
  | 'memoryDelete'
  | 'lookup'
  | 'diagnose'
  | 'refactor'
  | 'other';

export interface ToolPart {
  readonly verb: ToolVerb;
  readonly count: number;
  /** For WebFetch, label the number of attempts when a page was requested again. */
  readonly repeated?: boolean;
  /** The object, when the verb has exactly one call. */
  readonly target: string | undefined;
}

export interface GroupSummary {
  readonly parts: readonly ToolPart[];
  readonly added: number;
  readonly removed: number;
  /** In progress while any call is; otherwise the worst final state. */
  readonly status: ItemStatus;
}

const VERB_ORDER: readonly ToolVerb[] = [
  'skill',
  'read',
  'search',
  'find',
  'edit',
  'command',
  'fetch',
  'web',
  'browser',
  'mcp',
  'agent',
  'memorySave',
  'memoryRead',
  'memoryIndex',
  'memoryDelete',
  'lookup',
  'diagnose',
  'refactor',
  'other',
];

function toolOf(item: Item): string {
  return 'tool' in item ? item.tool : item.type;
}

function argument(item: Item, name: string): string | undefined {
  if (!('arguments' in item)) {
    return undefined;
  }
  const value = item.arguments[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** What a tool call does. */
export function verbOf(item: Item, compact = false): ToolVerb {
  if (compact && item.type === 'dynamicToolCall' && item.tool === 'Skill') return 'skill';
  switch (item.type) {
    case 'fileChange':
      return 'edit';
    case 'commandExecution':
      return 'command';
    case 'webFetch':
      return 'fetch';
    case 'webSearch':
      return 'web';
    case 'browser':
      return 'browser';
    case 'mcpToolCall':
      return 'mcp';
    case 'subagent':
      return 'agent';
    default:
      break;
  }
  switch (toolOf(item)) {
    case 'Read':
      return 'read';
    case 'Grep':
    case 'AstGrep':
      return 'search';
    case 'AstEdit':
      return 'refactor';
    case 'Glob':
      return 'find';
    case 'Memory':
      return memoryVerb(item);
    case 'LSP':
      return lspVerb(item);
    default:
      return 'other';
  }
}

/** What an `LSP` call does (ADR-0148): a lookup, a file's problems, or an edit. */
function lspVerb(item: Item): ToolVerb {
  switch (argument(item, 'operation')) {
    case 'diagnostics':
      return 'diagnose';
    case 'rename':
    case 'applyCodeAction':
    case 'moveFile':
      return 'refactor';
    default:
      return 'lookup';
  }
}

/** What a `Memory` call does (T47, design addendum section 4.1). */
function memoryVerb(item: Item): ToolVerb {
  switch (argument(item, 'action')) {
    case 'save':
      return 'memorySave';
    case 'delete':
      return 'memoryDelete';
    default:
      return argument(item, 'name') === undefined ? 'memoryIndex' : 'memoryRead';
  }
}

/** The last component of a path. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/u).filter((part) => part !== '');
  return parts.at(-1) ?? path;
}

/** Read accepts path; imported histories also use file_path. */
export function readPath(item: Item): string | undefined {
  return toolOf(item) === 'Read'
    ? (argument(item, 'path') ?? argument(item, 'file_path'))
    : undefined;
}

/** The URL as requested. Fragments never reach the HTTP server. */
function fetchUrl(item: Item): URL | undefined {
  if (item.type !== 'webFetch') return undefined;
  const url = URL.canParse(item.url) ? new URL(item.url) : undefined;
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
  url.hash = '';
  return url;
}

/** Show the search terms on a search page, or the path of an expanded ordinary fetch.
 * Other parameters (including signed URL tokens), credentials and fragments stay out of labels. */
export function fetchTarget(item: Extract<Item, { type: 'webFetch' }>, showPath = false): string {
  const url = fetchUrl(item);
  if (!url) return item.tool;
  const path = url.pathname.replace(/\/+$/u, '');
  const host = url.hostname.toLowerCase();
  let term: string | null = null;
  if (
    /\/(?:search|results)$/iu.test(path) ||
    ((host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) &&
      ['', '/html', '/lite'].includes(path))
  ) {
    term =
      url.searchParams.get('q') ??
      url.searchParams.get('query') ??
      url.searchParams.get('search_query');
    if (!term && (host === 'search.yahoo.com' || host.endsWith('.search.yahoo.com')))
      term = url.searchParams.get('p');
  } else if ((host === 'baidu.com' || host.endsWith('.baidu.com')) && path === '/s') {
    term = url.searchParams.get('wd');
  }
  const query = term?.replace(/\s+/gu, ' ').trim();
  if (query) return url.host + ' · ' + revealBidi(query);
  return showPath ? url.host + path : url.host;
}

/** What a call acts on, as one short label. */
export function activityTarget(item: Item, compact: boolean): string {
  if (compact && item.type === 'dynamicToolCall' && item.tool === 'Skill') {
    return argument(item, 'skill')?.trim() ?? item.tool;
  }
  if (compact && item.type === 'commandExecution') {
    const command = item.command.trimStart();
    // These CLIs use a named subcommand. Do not include scripts, paths or option values.
    const subcommand =
      /^(?:ego-browser|git|npm|pnpm|yarn|cargo) [a-z][a-z0-9-]{0,31}(?=\s|$)/u.exec(command);
    return subcommand?.[0] ?? /^([\w.+-]+)(?:\s|$)/u.exec(command)?.[1] ?? item.tool;
  }
  return targetOf(item);
}

export function targetOf(item: Item): string {
  switch (item.type) {
    case 'fileChange':
      return baseName(item.path);
    case 'webFetch':
      return fetchTarget(item);
    case 'mcpToolCall':
      return `${item.server} · ${item.serverTool}`;
    case 'subagent':
      return item.description ?? item.tool;
    case 'commandExecution':
      return item.command.split('\n', 1)[0] ?? item.command;
    case 'webSearch':
      return item.query;
    case 'browser':
      return item.description ?? item.tool;
    default:
      break;
  }
  switch (verbOf(item)) {
    case 'read': {
      const path = readPath(item);
      return path === undefined ? toolOf(item) : baseName(path);
    }
    case 'search':
    case 'find':
      return argument(item, 'pattern') ?? toolOf(item);
    case 'memorySave':
    case 'memoryRead':
    case 'memoryDelete':
      return argument(item, 'name')?.trim() ?? toolOf(item);
    case 'lookup':
    case 'diagnose':
    case 'refactor': {
      const path = argument(item, 'path');
      // A structural rewrite (ADR-0149) is named by its pattern, like a search.
      if (toolOf(item) === 'AstEdit') return argument(item, 'pattern') ?? toolOf(item);
      return (
        argument(item, 'symbol') ??
        argument(item, 'query') ??
        (path === undefined ? toolOf(item) : baseName(path))
      );
    }
    default:
      return toolOf(item);
  }
}

const STATUS_RANK: Record<ItemStatus, number> = {
  completed: 0,
  declined: 1,
  interrupted: 2,
  failed: 3,
  inProgress: 4,
};

/** Verbs counted by what they act on: reading one file twice is reading one file. */
const COUNT_TARGETS: ReadonlySet<ToolVerb> = new Set(['read', 'edit']);

/** The summary of a group's calls; thinking in the group is not a call. */
export function summarize(items: readonly Item[], compact = false): GroupSummary {
  const byVerb = new Map<ToolVerb, Item[]>();
  let added = 0;
  let removed = 0;
  let status: ItemStatus = 'completed';
  for (const item of items) {
    if (item.type === 'reasoning') continue;
    const verb = verbOf(item, compact);
    byVerb.set(verb, [...(byVerb.get(verb) ?? []), item]);
    if (item.type === 'fileChange' && item.diff !== undefined && item.diff !== null) {
      added += item.diff.added;
      removed += item.diff.removed;
    }
    // An `LSP` edit changes several files (ADR-0148).
    if (item.type === 'dynamicToolCall') {
      for (const change of item.changes ?? []) {
        added += change.added;
        removed += change.removed;
      }
    }
    if (STATUS_RANK[item.status] > STATUS_RANK[status]) {
      status = item.status;
    }
  }
  const parts = VERB_ORDER.flatMap((verb) => {
    const calls = byVerb.get(verb);
    if (calls === undefined) {
      return [];
    }
    if (verb === 'fetch' && calls.length > 1) {
      const urls = calls.map(fetchUrl);
      const hosts = new Set(urls.map((url) => url?.host));
      const repeated =
        new Set(calls.map((call, index) => urls[index]?.href ?? call.itemId)).size < calls.length;
      return [
        {
          verb,
          count: calls.length,
          target: hosts.size === 1 ? urls[0]?.host : undefined,
          ...(repeated ? { repeated: true } : {}),
        },
      ];
    }
    const count = COUNT_TARGETS.has(verb)
      ? new Set(calls.map((call) => targetOf(call))).size
      : calls.length;
    const only = count === 1 ? calls[0] : undefined;
    return [
      { verb, count, target: only === undefined ? undefined : activityTarget(only, compact) },
    ];
  });
  return { parts, added, removed, status };
}

/** The message of each verb ("Read 3 files"). */
export const VERB_MESSAGE: Record<ToolVerb, MessageId> = {
  skill: 'transcript.tool.skill',
  command: 'transcript.tool.command',
  web: 'transcript.tool.web',
  browser: 'transcript.tool.browser',
  read: 'transcript.tool.read',
  search: 'transcript.tool.search',
  find: 'transcript.tool.find',
  edit: 'transcript.tool.edit',
  fetch: 'transcript.tool.fetch',
  mcp: 'transcript.tool.mcp',
  agent: 'transcript.tool.agent',
  memorySave: 'transcript.tool.memorySave',
  memoryRead: 'transcript.tool.memoryRead',
  memoryIndex: 'transcript.tool.memoryIndex',
  memoryDelete: 'transcript.tool.memoryDelete',
  lookup: 'transcript.tool.lookup',
  diagnose: 'transcript.tool.diagnose',
  refactor: 'transcript.tool.refactor',
  other: 'transcript.tool.other',
};

/** The same wording for the visual summary and its accessible name. */
export function partText(
  part: ToolPart,
  t: (id: MessageId, values: Record<string, string | number>) => string,
  target = part.target ?? '',
): string {
  const message = part.repeated ? 'transcript.tool.fetchAttempts' : VERB_MESSAGE[part.verb];
  const label = t(message, { count: part.count, target });
  return part.verb === 'fetch' && part.count > 1 && part.target ? label + ' · ' + target : label;
}

/** The message of each status. */
export const STATUS_MESSAGE: Record<ItemStatus, MessageId> = {
  inProgress: 'transcript.tool.status.inProgress',
  completed: 'transcript.tool.status.completed',
  failed: 'transcript.tool.status.failed',
  declined: 'transcript.tool.status.declined',
  interrupted: 'transcript.tool.status.interrupted',
};
