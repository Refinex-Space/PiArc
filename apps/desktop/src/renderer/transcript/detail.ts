// The transcript's three views (architecture section 8.2, T29): normal shows tool calls as
// collapsed summaries and no thinking; thinking adds the thinking blocks (collapsed once done);
// detailed expands everything and shows the system reminders the model received (T27's
// `reminder` items). A Monitor's output (T32) shows in every view: it can wake the session, and
// the transcript tells what the model heard. The choice is presentation state, kept per session
// in this window only.
import { createContext, useContext, useSyncExternalStore } from 'react';

import { DEFAULT_PREFERENCES, type TranscriptDetail } from '../../shared/preferences.js';
import { useApp } from '../app/app-context.js';
import type { TranscriptRow } from '../store/transcript.js';

export const DetailContext = createContext<TranscriptDetail>(
  DEFAULT_PREFERENCES.appearance.conversationView,
);

export function useDetail(): TranscriptDetail {
  return useContext(DetailContext);
}

/** Whether `row` is shown in `detail`. */
export function shownIn(row: TranscriptRow | undefined, detail: TranscriptDetail): boolean {
  if (row?.kind !== 'item') return true;
  switch (row.item.type) {
    case 'reminder':
      return detail === 'detailed' || row.item.reminders.some((r) => r.type === 'monitorOutput');
    case 'reasoning':
      return detail !== 'normal';
    default:
      return true;
  }
}

const chosen = new Map<string, TranscriptDetail>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSessionDetail(id: string): TranscriptDetail {
  const { preferences } = useApp();
  return useSyncExternalStore(subscribe, () =>
    detailOf(id, preferences.appearance.conversationView),
  );
}

/** The view session `id` uses in this window. */
export function detailOf(id: string, fallback: TranscriptDetail): TranscriptDetail {
  return chosen.get(id) ?? fallback;
}

export function chooseDetail(id: string, detail: TranscriptDetail): void {
  chosen.set(id, detail);
  for (const listener of listeners) listener();
}
