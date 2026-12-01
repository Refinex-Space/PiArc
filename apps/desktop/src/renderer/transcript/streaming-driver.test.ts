import { expect, it, vi } from 'vitest';
import { SessionTranscript } from '../store/transcript.js';
import { StreamingDriver } from './streaming-driver.js';

it('starts parsing the first visible text immediately and paces the rest of a burst', () => {
  const transcript = new SessionTranscript();
  const stream = vi.fn();
  const driver = new StreamingDriver(
    { stream },
    {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => undefined,
    },
  );
  const stop = driver.follow(transcript);
  const item = { itemId: 'answer', type: 'agentMessage', status: 'inProgress', text: '' };
  const text = '123456789😀' + 'continued '.repeat(80);
  transcript.apply([
    { method: 'turn/started', params: { turnId: 'turn', sessionId: 'session', seq: 1, ts: 1 } },
    {
      method: 'item/started',
      params: { turnId: 'turn', sessionId: 'session', seq: 2, ts: 2, item },
    },
  ]);
  expect(stream).not.toHaveBeenCalled();
  transcript.apply([
    {
      method: 'item/completed',
      params: {
        turnId: 'turn',
        sessionId: 'session',
        seq: 3,
        ts: 3,
        item: { ...item, status: 'completed', text },
      },
    },
  ]);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(stream).toHaveBeenCalledWith(expect.any(String), '123456789😀', false);
  stop();
});
