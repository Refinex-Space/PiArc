import type { Node } from 'prosemirror-model';
import type { PendingAttachment } from './attachments.js';
import type { PendingBrowserContext } from './browser-context.js';
import type { ComposerSubmission, MentionSource } from './Composer.js';
import type { Draft } from '../shell/session-input.js';
import type { MentionData, ResourceMention } from './schema.js';
import { rememberAppIcon } from './app-icons.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Core's file search as the composer's `@` source, below the session's working directory. */
export function coreMentions(
  root: string | undefined,
  limit: number,
  resources: readonly ResourceMention[] = [],
  computerEnabled = false,
): MentionSource {
  const searchId = `mention-${crypto.randomUUID()}`;
  return {
    includesApplications: computerEnabled,
    acceptsResource: (id, environment) =>
      resources.some((r) => r.id === id && r.environment === environment),
    search: async (query) => {
      if (root === undefined) {
        return [];
      }
      const [fileResult, appResult] = await Promise.all([
        window.piarc.searchFiles(searchId, root, query, limit).catch((error: unknown) => {
          if (!computerEnabled && resources.length === 0) throw error;
          console.warn('[composer] file search unavailable', error);
          return '{"results":[]}';
        }),
        computerEnabled
          ? window.piarc
              .computerAdmin({ op: 'search', query, workspace: root })
              .catch((error: unknown) => {
                console.warn('[composer] native catalog unavailable', error);
                return '[]';
              })
          : Promise.resolve('[]'),
      ]);
      const value: unknown = JSON.parse(fileResult);
      const catalog: unknown = JSON.parse(appResult);
      if (Array.isArray(catalog)) {
        catalog.forEach((a: unknown) => {
          if (isRecord(a) && typeof a.id === 'string' && typeof a.icon === 'string')
            rememberAppIcon(a.id, a.icon);
        });
      }
      const apps: MentionData[] = Array.isArray(catalog)
        ? catalog.flatMap((a: unknown): MentionData[] =>
            isRecord(a) && typeof a.id === 'string' && typeof a.name === 'string'
              ? [
                  {
                    kind: 'application',
                    id: a.id,
                    label: a.name,
                    ...(typeof a.icon === 'string' ? { icon: a.icon } : {}),
                  },
                ]
              : [],
          )
        : [];
      const results = isRecord(value) && Array.isArray(value.results) ? value.results : [];
      const needle = query.toLowerCase();
      const references = resources
        .filter((r) => r.label.toLowerCase().includes(needle) || r.resourceType.includes(needle))
        .slice(0, Math.min(5, limit));
      const files = results.flatMap((result: unknown): MentionData[] =>
        isRecord(result) && typeof result.path === 'string' && typeof result.name === 'string'
          ? [{ id: result.path, label: result.name, path: result.path }]
          : [],
      );
      return [...apps.slice(0, 5), ...references, ...files].slice(0, limit);
    },
    cancel: () => {
      window.piarc.cancelFileSearch(searchId).catch((error: unknown) => {
        console.error('[conversation] cannot cancel the file search', error);
      });
    },
  };
}

export function draftOf(submission: ComposerSubmission): Draft {
  return {
    text: submission.text,
    mentions: submission.spans,
    pending: submission.attachments,
    stored: [],
  };
}

/** Draft content held by its workspace or session in this window. */
export interface EditorDraft {
  doc?: Node;
  files?: readonly PendingAttachment[];
  /** Browser context attachments (B3.5). */
  contexts?: readonly PendingBrowserContext[];
}
