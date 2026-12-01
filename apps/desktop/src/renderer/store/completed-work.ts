// Derive presentation rows from the original timeline. The timeline remains the source for
// search, copying, branch navigation and the two more detailed views.
import type { CompletedWork } from '@piarc/protocol';
import type { SessionTranscript, TranscriptRow } from './transcript.js';
import { readPath } from '../transcript/rows/summary.js';
import { isImagePath } from '../files/file-path.js';

export interface WorkSection {
  readonly kind: 'work';
  readonly id: string;
  readonly turnId: string;
  readonly members: readonly string[];
  readonly answers: readonly string[];
  readonly durationMs: number | undefined;
  readonly failures: number;
}

function failuresInGroup(
  row: Extract<TranscriptRow, { kind: 'group' }>,
  transcript: SessionTranscript,
  turnId: string,
): number | undefined {
  let failures = 0;
  for (const id of row.members) {
    const member = transcript.row(id);
    if (member?.kind !== 'item' || member.turnId !== turnId) return undefined;
    const { item } = member;
    if (item.status !== 'completed' && item.status !== 'failed') return undefined;
    if (
      item.type === 'browser' ||
      (item.type === 'dynamicToolCall' &&
        item.tool === 'Memory' &&
        (item.arguments.action === 'save' || item.arguments.action === 'delete')) ||
      (item.type === 'commandExecution' && item.execution?.task) ||
      isImagePath(readPath(item) ?? '')
    )
      return undefined;
    if (item.status === 'failed') failures++;
  }
  return failures;
}

export function workSections(
  transcript: SessionTranscript,
  records: ReadonlyMap<string, CompletedWork>,
): Map<string, WorkSection> {
  const sections = new Map<string, WorkSection>();
  const ids = transcript.rowIds();
  for (const [id, work] of records) {
    const row = transcript.row(id);
    if (row?.kind !== 'item' || !row.turnId || row.item.type !== 'agentMessage') continue;
    const turnId = row.turnId;
    let start = transcript.rowIndex(id);
    // A turn or a steer begins at a user message. An orphaned page cannot be folded.
    while (start >= 0) {
      const previous = transcript.row(ids[start] ?? '');
      if (previous?.kind === 'item' && previous.item.type === 'userMessage') {
        if (previous.turnId !== turnId) start = -1;
        break;
      }
      start--;
    }
    if (start < 0) continue;
    start++;
    const progress = new Set(work.progress);
    const firstAnswer = transcript.rowIndex(work.answers[0] ?? '');
    // A prefix or a middle page on its own cannot establish the full exchange.
    if (
      firstAnswer < start ||
      work.answers.at(-1) !== id ||
      ![...work.progress, ...work.answers].every((key) => {
        const message = transcript.row(key);
        return (
          message?.kind === 'item' &&
          message.turnId === turnId &&
          message.item.type === 'agentMessage' &&
          message.item.status === 'completed' &&
          transcript.rowIndex(key) >= start
        );
      })
    )
      continue;

    let segment = 0;
    let lastSection: WorkSection | undefined;
    let members: string[] = [];
    let failures = 0;
    const flush = () => {
      const first = members[0];
      if (first && (members.length > 1 || progress.has(first))) {
        const key = 'work:' + turnId + ':' + String(segment++);
        lastSection = {
          kind: 'work',
          id: key,
          turnId,
          members,
          failures,
          durationMs: undefined,
          answers: work.answers,
        };
        sections.set(key, lastSection);
      }
      members = [];
      failures = 0;
    };
    for (let i = start; i < firstAnswer; i++) {
      const key = ids[i];
      if (key === undefined) continue;
      const step = transcript.row(key);
      // These have no row in normal view.
      if (
        step?.kind === 'item' &&
        (step.item.type === 'reasoning' ||
          (step.item.type === 'reminder' &&
            step.item.reminders.every((r) => r.type !== 'monitorOutput')))
      )
        continue;
      const count = step?.kind === 'group' ? failuresInGroup(step, transcript, turnId) : undefined;
      if (count !== undefined || progress.has(key)) {
        members.push(key);
        failures += count ?? 0;
      } else flush();
    }
    flush();
    // The time belongs to the whole turn, even if a visible result separates its sections.
    if (lastSection && work.durationMs != null)
      sections.set(lastSection.id, { ...lastSection, durationMs: work.durationMs });
  }
  return sections;
}
