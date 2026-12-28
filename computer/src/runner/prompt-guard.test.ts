import { describe, expect, it } from 'vitest';
import { WITHHELD, guardStream, shingles } from './prompt-guard.js';

const SECRET = 'the quick brown fox jumps over the lazy dog while the cat sleeps by the warm fire tonight';
const set = shingles([SECRET]);
/** Streams `s` in `size`-character deltas. */
const streamed = (s: string, size: number) => {
  const g = guardStream(set);
  let out = '';
  for (let i = 0; i < s.length; i += size) out += g.push(s.slice(i, i + size));
  return out + g.flush();
};

describe('prompt guard', () => {
  it('posts nothing of a leak however the stream is split', () => {
    const s = `Ok.\n${SECRET}\nDone.`;
    for (const size of [1, 3, 7, 50, s.length]) {
      const out = streamed(s, size);
      expect(out).toBe(`Ok.\n${WITHHELD}\nDone.`);
    }
  });
});
