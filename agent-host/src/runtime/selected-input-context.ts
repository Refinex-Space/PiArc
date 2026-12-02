// A piarc.input entry belongs to the following Pi user message (the history projection uses
// the same relation). Only model requests receive the contextual fragments. An edited,
// cancelled or compacted-away input cannot inject context into another turn.
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type {
  ExtensionFactory,
  SessionEntry,
  SessionManager,
} from '@earendil-works/pi-coding-agent';

import { reminderMessage } from '../harness/reminders.js';
import { INPUT_ENTRY } from './input.js';
import { contentText, isObject } from './items.js';

export function selectedInputProjection() {
  let leaf: string | null = null;
  let pending: string | undefined;
  // Only retain user messages that share a timestamp with a reference. The order resolves
  // two steering messages accepted in the same millisecond, even with identical prose.
  interface User {
    text: string;
    context: string | undefined;
  }
  const selected = new Map<number, User[]>();
  let lastTime: number | undefined;
  let simultaneous: User[] = [];

  return (
    messages: AgentMessage[],
    sessionManager: Pick<SessionManager, 'getLeafId' | 'getEntry'>,
  ): AgentMessage[] => {
    let cursor = sessionManager.getLeafId();
    const delta: SessionEntry[] = [];
    while (cursor !== leaf && cursor !== null) {
      const entry = sessionManager.getEntry(cursor);
      if (!entry) break;
      delta.push(entry);
      cursor = entry.parentId;
    }
    if (cursor !== leaf) {
      selected.clear();
      pending = undefined;
      lastTime = undefined;
    }
    leaf = sessionManager.getLeafId();
    for (const entry of delta.reverse()) {
      if (entry.type === 'custom' && entry.customType === INPUT_ENTRY) {
        const data: unknown = entry.data;
        pending =
          isObject(data) && typeof data.referenceContext === 'string'
            ? data.referenceContext
            : undefined;
      } else if (entry.type === 'message' && entry.message.role === 'user') {
        const { timestamp, content } = entry.message;
        if (lastTime !== timestamp) simultaneous = selected.get(timestamp) ?? [];
        lastTime = timestamp;
        simultaneous.push({ text: contentText(content) ?? '', context: pending });
        if (pending) selected.set(timestamp, simultaneous);
        pending = undefined;
      }
    }
    if (!selected.size) return messages;
    // Pi supplies only the surviving suffix after compaction. Match from newest to oldest.
    const positions = new Map<number, number>();
    const fragments = new Map<AgentMessage, string>();
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role !== 'user') continue;
      const bucket = selected.get(message.timestamp);
      if (!bucket) continue;
      const index = (positions.get(message.timestamp) ?? bucket.length) - 1;
      positions.set(message.timestamp, index);
      const match = bucket[index];
      if (match?.context && match.text === contentText(message.content))
        fragments.set(message, match.context);
    }
    if (!fragments.size) return messages;
    return messages.flatMap((message): AgentMessage[] => {
      const text = fragments.get(message);
      if (!text) return [message];
      return [
        message,
        {
          role: 'custom',
          timestamp: message.timestamp,
          ...reminderMessage([
            {
              key: 'input-references',
              type: 'inputReferences',
              source: 'composer',
              category: 'skills',
              text,
            },
          ]),
        },
      ];
    });
  };
}

export const selectedInputContext: ExtensionFactory = (pi) => {
  const project = selectedInputProjection();
  pi.on('context', ({ messages }, { sessionManager }) => {
    const projected = project(messages, sessionManager);
    return projected === messages ? undefined : { messages: projected };
  });
};
