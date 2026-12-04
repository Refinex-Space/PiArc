// Core's transcript window answer (`transcriptWindow`, `subagentTranscript`), checked before the
// store reads it.
import type { TranscriptEntry } from './transcript.js';
import {
  isRecord,
  verificationKind,
  verificationOf,
  type VerificationOwner,
} from './verification.js';

/** `{ start, items: [{ entryId, turnId?, item }], harness?, branches? }` from JSON text. */
export function parseWindow(
  text: string,
  owner?: VerificationOwner,
): {
  start: number;
  items: TranscriptEntry[];
  harness?: unknown;
  branches?: unknown;
} {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || !Array.isArray(value.items)) {
    return { start: 0, items: [] };
  }
  const start = typeof value.start === 'number' ? value.start : 0;
  const facts = new Map(
    owner && Array.isArray(value.verification)
      ? value.verification.flatMap((raw: unknown) => {
          const fact = verificationOf(raw, owner);
          return fact === undefined ? [] : [[fact.attemptId, fact] as const];
        })
      : [],
  );
  const page = { start, limit: value.items.length };
  const items = value.items.flatMap((entry: unknown): TranscriptEntry[] => {
    if (!isRecord(entry) || typeof entry.entryId !== 'string') return [];
    const turnId = typeof entry.turnId === 'string' ? entry.turnId : undefined;
    const item = entry.item;
    const fact =
      typeof entry.verificationId === 'string' ? facts.get(entry.verificationId) : undefined;
    const receipt =
      fact !== undefined &&
      isRecord(item) &&
      fact.toolCallId === item.itemId &&
      (owner?.root !== owner?.session || fact.turnId === turnId) &&
      fact.kind === verificationKind(item)
        ? { fact, page }
        : undefined;
    return [
      {
        entryId: entry.entryId,
        ...(turnId === undefined ? {} : { turnId }),
        ...(typeof entry.at === 'number' && Number.isFinite(entry.at) ? { at: entry.at } : {}),
        ...(entry.failure === undefined ? {} : { failure: entry.failure }),
        ...(entry.work === undefined ? {} : { work: entry.work }),
        ...(receipt === undefined ? {} : { receipt }),
        item,
      },
    ];
  });
  return {
    start,
    items,
    harness: value.harness,
    branches: value.branches,
  };
}
