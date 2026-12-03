import { useEffect, useMemo } from 'react';

import type { Item } from '@piarc/protocol';
import { HISTORY } from '../transcript/constants.js';
import { parseWindow } from './history-window.js';
import type { TaskList } from './tasks.js';
import type { SessionTranscript, VerificationReceipt } from './transcript.js';
import type { VerificationOwner, VerificationPage } from './verification.js';

type ReadWindow = (start: number | null, limit: number) => Promise<string>;
const RECENT_EVIDENCE = 80;

function canRecheck({ fact }: VerificationReceipt): boolean {
  return fact.kind === 'command' && fact.inputPaths.length > 0;
}

function mayHaveReceipt(item: Item): boolean {
  return (
    item.type === 'commandExecution' ||
    item.type === 'browser' ||
    (item.type === 'dynamicToolCall' && item.tool === 'PrepareWorkspace')
  );
}

function needsToolCompletion(receipt: VerificationReceipt | undefined): boolean {
  return !receipt || (receipt.fact.status === 'running' && receipt.fact.taskId === undefined);
}

/** Re-read existing Core windows after relevant events, with one request in flight per view. */
class VerificationRefresh {
  private active = false;
  private activation = 0;
  private reading = false;
  private readonly requested = new Map<number | null, number>();

  constructor(
    private readonly transcript: SessionTranscript,
    private readonly readWindow: ReadWindow,
    private readonly owner: VerificationOwner,
  ) {}

  start(): () => void {
    this.activation++;
    this.active = true;
    return () => {
      this.active = false;
      this.requested.clear();
    };
  }

  read = (page?: VerificationPage, limit = RECENT_EVIDENCE): void => {
    if (!this.active) return;
    const start = page?.start ?? null;
    this.requested.set(start, Math.max(this.requested.get(start) ?? 0, page?.limit ?? limit));
    if (!this.reading) {
      this.reading = true;
      queueMicrotask(() => void this.flush());
    }
  };

  refreshInputs(): void {
    for (const receipt of this.transcript.verificationRows()) {
      if (canRecheck(receipt)) this.read(receipt.page);
    }
  }

  private async flush(): Promise<void> {
    try {
      for (const [start, limit] of this.requested) {
        this.requested.delete(start);
        const activation = this.activation;
        const revision = this.transcript.verificationRevision();
        try {
          const text = await this.readWindow(start, limit);
          if (!this.active || activation !== this.activation) continue;
          const items = parseWindow(text, this.owner).items;
          if (items.length === 0 && start !== null)
            this.transcript.verificationUnavailable(start, limit, revision);
          else this.transcript.updateVerification(items, revision);
        } catch (failure) {
          if (this.active && activation === this.activation) {
            if (start !== null) this.transcript.verificationUnavailable(start, limit, revision);
            console.error('[conversation] cannot refresh verification', failure);
          }
        }
      }
    } finally {
      this.reading = false;
    }
  }
}

/** No timer and no lookups for an untouched chat. A task snapshot only wakes its own receipt. */
export function useVerificationRefresh(
  transcript: SessionTranscript,
  readWindow: ReadWindow,
  root: string,
  session: string,
  tasks: TaskList | undefined,
  focused: boolean,
) {
  const reader = useMemo(
    () => new VerificationRefresh(transcript, readWindow, { root, session }),
    [transcript, readWindow, root, session],
  );
  useEffect(() => {
    const stop = reader.start();
    const handled = new WeakSet<Item>();
    const terminal = new Set<string>();
    const pending = new Set<string>();
    function taskChanged() {
      const running = transcript
        .verificationRows()
        .filter(
          ({ fact, unavailable }) => fact.taskId && (fact.status === 'running' || unavailable),
        );
      if (!running.length) return;
      for (const task of tasks?.all ?? []) {
        if (
          task.ownerSessionId !== root ||
          task.sessionId !== session ||
          task.status === 'running' ||
          terminal.has(task.taskId)
        )
          continue;
        const receipt = running.find(
          ({ fact }) => fact.taskId === task.taskId && fact.toolCallId === task.toolCallId,
        );
        if (!receipt) continue;
        terminal.add(task.taskId);
        if (receipt.fact.status === 'running') reader.read(receipt.page);
      }
    }
    const stopRows = transcript.subscribeChanges((ids) => {
      let read = false;
      let recheck = false;
      let observed = false;
      for (const id of ids) {
        const row = transcript.row(id);
        if (row?.kind !== 'item') continue;
        if (row.receipt) {
          observed ||= row.receipt.fact.taskId !== undefined;
          if (!needsToolCompletion(row.receipt)) pending.delete(id);
        }
        if (row.endedAt === undefined || handled.has(row.item)) continue;
        handled.add(row.item);
        if (
          mayHaveReceipt(row.item) &&
          row.item.status !== 'declined' &&
          needsToolCompletion(row.receipt)
        ) {
          if (transcript.isRunning()) pending.add(id);
          read = true;
        }
        if (row.item.type === 'fileChange' && row.item.status === 'completed') recheck = true;
      }
      if (read)
        reader.read(undefined, transcript.isRunning() ? RECENT_EVIDENCE : HISTORY.pageItems);
      if (recheck) reader.refreshInputs();
      if (observed) taskChanged();
    });
    const stopState = transcript.subscribeState(() => {
      if (!transcript.isRunning() && pending.size > 0) {
        pending.clear();
        reader.read(undefined, HISTORY.pageItems);
      }
    });
    const stopTasks = tasks?.subscribe(taskChanged);
    taskChanged();
    return () => {
      stop();
      stopRows();
      stopState();
      stopTasks?.();
    };
  }, [reader, root, session, tasks, transcript]);
  useEffect(() => {
    if (focused) reader.refreshInputs();
  }, [focused, reader]);
  return reader.read;
}
