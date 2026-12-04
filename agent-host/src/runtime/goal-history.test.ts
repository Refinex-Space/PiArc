import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '@piarc/protocol';
import { goalEvidenceWindow } from './history.js';

function command(entry: string, receipt: string, cmd: string): HistoryItem {
  return {
    entryId: entry,
    turnId: 't',
    verificationId: receipt,
    item: {
      type: 'commandExecution',
      itemId: entry,
      status: 'completed',
      tool: 'Bash',
      arguments: { command: cmd },
      command: cmd,
    },
  };
}
describe('goal evidence selection', () => {
  it('returns the latest attempt for a retained semantic receipt without an explicit command', () => {
    const cmd = 'node --test fixture.cjs';
    const items = [
      command('first', 'old', cmd),
      command('second', 'later', cmd),
      ...Array.from({ length: 40 }, (_, i) => command('e' + String(i), 'r' + String(i), 'other')),
    ];
    const page = goalEvidenceWindow(items, [], ['old']);
    expect(page.items.map((row) => row.verificationId)).toContain('later');
  });

  it('keeps earlier accepted proof and the latest conflicting run beyond 10,000 conversation rows', () => {
    const old = command('initial', 'accepted', 'node --test selected.cjs');
    const latest = command('new', 'conflict', 'node --test selected.cjs');
    const items: HistoryItem[] = [
      old,
      ...Array.from({ length: 10000 }, (_, i): HistoryItem => ({
        entryId: 'e' + String(i),
        item: {
          type: 'agentMessage',
          status: 'completed',
          itemId: 'm' + String(i),
          text: 'Working.',
        },
      })),
      latest,
      ...Array.from({ length: 64 }, (_, i) =>
        command('call' + String(i), 'r' + String(i), 'other'),
      ),
    ];
    const durations: number[] = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      const page = goalEvidenceWindow(items, ['node --test selected.cjs'], ['accepted']);
      durations.push(performance.now() - start);
      expect(page.items.map((r) => r.entryId).slice(0, 2)).toEqual(['initial', 'new']);
      expect(page.total).toBe(34);
    }
    if (process.env.PIARC_GOAL_BENCH === '1') {
      durations.sort((a, b) => a - b);
      console.log(
        'GOAL_SELECTION',
        JSON.stringify({
          inputItems: items.length,
          returnedItems: 34,
          runs: durations.length,
          medianMs: durations[12],
          p95Ms: durations[23],
        }),
      );
    }
  });
});
