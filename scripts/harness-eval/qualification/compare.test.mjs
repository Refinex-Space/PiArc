import { expect, it } from 'vitest';
import { clusterInterval, pairedResults } from './compare.mjs';

const row = (
  /** @type {string} */ task,
  /** @type {number} */ repeat,
  /** @type {boolean} */ passed,
) => ({
  task,
  repeat,
  pairId: task + String(repeat),
  initialSha256: 'initial',
  started: true,
  gradable: true,
  passed,
  state: passed ? 'pass' : 'target-failure',
  completion: 'completed',
  cause: null,
  transport: { returnedModel: 'snap', attempts: 1 },
});

it('compares the same attempts, keeps both kinds of ties and uses the first scheduled pair', () => {
  const left = [row('a', 2, false), row('a', 1, true), row('a', 3, true), row('b', 1, false)];
  const right = [row('a', 2, true), row('a', 1, true), row('a', 3, true), row('b', 1, false)];
  const r = pairedResults(left, right, ['a', 'b'], 3);
  expect(r.overall).toMatchObject({
    wins: 1,
    losses: 0,
    bothPass: 2,
    bothFail: 1,
    complete: 4,
    planned: 4,
  });
  expect(r.overall.difference.value).toBeCloseTo(1 / 6);
  expect(r.overall.first).toMatchObject({ leftPassed: 0, rightPassed: 1, tasks: 2 });
  expect(r.overall.allThree).toMatchObject({
    leftPassed: 0,
    rightPassed: 1,
    fullyObservedTasks: 1,
    plannedTasks: 2,
  });
  expect(r.overall.difference.tasks).toBe(2);
  expect(clusterInterval([0, 0, 0, 0]).lower).toBeLessThan(0);
  expect(clusterInterval([0]).lower).toBe(null);
});

it('keeps an unstarted slot, an unavailable observation and an initial-state mismatch out of scorable pairs', () => {
  const left = [row('a', 1, false), row('b', 1, false), row('c', 1, false)];
  const right = [
    {
      ...row('a', 1, false),
      started: false,
      gradable: false,
      state: 'NOT RUN',
      cause: 'peer-cli-missing',
    },
    {
      ...row('b', 1, false),
      gradable: false,
      state: 'budget-or-interrupt',
      cause: 'trial-timeout',
    },
    { ...row('c', 1, true), initialSha256: 'different' },
  ];
  const r = pairedResults(left, right, ['a', 'b', 'c'], 1);
  expect(r.overall).toMatchObject({ started: 2, complete: 0, planned: 3, wins: 0, bothFail: 0 });
  expect(r.overall.exclusions).toEqual({
    'unstarted-side': 1,
    'unscorable-side': 1,
    'initial-state-mismatch': 1,
  });
});

it('rejects unpaired duplicates and guards the paired estimate against missing response identities', () => {
  const a = row('a', 1, false);
  expect(() => pairedResults([a, a], [a], ['a'], 1)).toThrow('duplicate-trial-slot');
  const b = { ...a, transport: { returnedModel: null, attempts: 1 } };
  expect(pairedResults([a], [b], ['a'], 1).overall.exclusions).toEqual({
    'model-return-unobserved': 1,
  });
});

it('reports three successes on a fully started side when the other side lacks a device', () => {
  const left = [row('a', 1, true), row('a', 2, true), row('a', 3, true)];
  const right = [
    row('a', 1, true),
    { ...row('a', 2, false), started: false, gradable: false, state: 'NOT RUN' },
    row('a', 3, true),
  ];
  const r = pairedResults(left, right, ['a'], 3);
  expect(r.overall.allThree).toEqual({
    plannedTasks: 1,
    fullyObservedTasks: 0,
    leftStartedTasks: 1,
    rightStartedTasks: 0,
    leftScorableTasks: 1,
    rightScorableTasks: 0,
    leftPassed: 1,
    rightPassed: 0,
  });
  expect(r.perTask[0]?.allThree.leftPassed).toBe(true);
  expect(r.perTask[0]?.allThree.rightPassed).toBe(null);
});
