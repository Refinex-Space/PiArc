import { describe, expect, it } from 'vitest';

import { retryWhileBusy } from './maker-dmg.mjs';

const busy = () =>
  new Error('hdiutil create ... failed (1):\nhdiutil: create failed - Resource busy');
const noWait = () => Promise.resolve();

describe('hdiutil retries', () => {
  it('tries again while the image is busy, then succeeds', async () => {
    let calls = 0;
    /** @type {number[]} */
    const waits = [];
    const result = await retryWhileBusy(
      () => {
        calls += 1;
        return calls < 3 ? Promise.reject(busy()) : Promise.resolve('made');
      },
      {
        wait: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
      },
    );
    expect(result).toBe('made');
    expect(calls).toBe(3);
    expect(waits).toEqual([3000, 6000]);
  });

  it('does not retry another failure', async () => {
    let calls = 0;
    const action = () => {
      calls += 1;
      return Promise.reject(new Error('hdiutil: create failed - No space left on device'));
    };
    await expect(retryWhileBusy(action, { wait: noWait })).rejects.toThrow('No space left');
    expect(calls).toBe(1);
  });

  it('gives up after the last try with the busy error', async () => {
    let calls = 0;
    const action = () => {
      calls += 1;
      return Promise.reject(busy());
    };
    await expect(retryWhileBusy(action, { tries: 4, wait: noWait })).rejects.toThrow(
      'Resource busy',
    );
    expect(calls).toBe(4);
  });
});
