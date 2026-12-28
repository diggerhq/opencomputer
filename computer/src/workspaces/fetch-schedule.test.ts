import { describe, expect, it } from 'vitest';
import { Freshness, keyedQueue, limit } from './fetch-schedule.js';

describe('Freshness', () => {
  it('a push notification makes it stale until a fetch that started after it', () => {
    let now = 1000;
    const f = new Freshness(() => now);
    f.fetchedFrom('a', 1000);
    now = 2000;
    f.pushedNow('a');
    expect(f.fresh('a', 60_000)).toBe(false);
    // A fetch that started before the push and ended after it does not count.
    f.fetchedFrom('a', 1500);
    expect(f.fresh('a', 60_000)).toBe(false);
    // Same millisecond as the push: not provably after it.
    f.fetchedFrom('a', 2000);
    expect(f.fresh('a', 60_000)).toBe(false);
    now = 2500;
    f.fetchedFrom('a', 2001);
    expect(f.fresh('a', 60_000)).toBe(true);
  });
});

describe('keyedQueue', () => {
  it('runs one function per key at a time, other keys in parallel', async () => {
    const q = keyedQueue();
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a1 = q('a', async () => (log.push('a1 start'), await gate, log.push('a1 end')));
    const a2 = q('a', async () => log.push('a2'));
    const b = q('b', async () => log.push('b'));
    await b;
    expect(log).toEqual(['a1 start', 'b']);
    release();
    await Promise.all([a1, a2]);
    expect(log).toEqual(['a1 start', 'b', 'a1 end', 'a2']);
  });
});

describe('limit', () => {
  it('frees the slot when a function throws', async () => {
    const run = limit(1);
    await expect(run(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await run(async () => 1)).toBe(1);
  });
});
