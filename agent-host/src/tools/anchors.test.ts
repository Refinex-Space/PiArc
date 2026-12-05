import { describe, expect, it } from 'vitest';

import { anchoredChunks, anchoredText, tagOf } from './anchors.js';

describe('line anchors', () => {
  it('anchors whole texts like Read numbers lines', () => {
    expect(anchoredText('a\r\nb\n\nc')).toBe(
      `1:${tagOf('a')}\ta\r\n2:${tagOf('b')}\tb\n3:${tagOf('')}\t\n4:${tagOf('c')}\tc`,
    );
    expect(anchoredText('\ufeffx\n')).toBe(`1:${tagOf('x')}\tx\n`);
    expect(anchoredText('')).toBe('');
  });

  it('anchors a stream split inside lines and characters', async () => {
    const bytes = Buffer.from('第一行\nsecond line\nlast', 'utf8');
    const pieces = [bytes.subarray(0, 2), bytes.subarray(2, 11), bytes.subarray(11)];
    async function* source(): AsyncGenerator<Uint8Array> {
      for (const piece of pieces) {
        await Promise.resolve();
        yield piece;
      }
    }
    let out = '';
    for await (const chunk of anchoredChunks(source())) out += Buffer.from(chunk).toString('utf8');
    expect(out).toBe(anchoredText('第一行\nsecond line\nlast'));
  });
});
