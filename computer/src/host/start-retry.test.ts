import { describe, expect, it } from 'vitest';
import { PodmanError } from './sandbox/podman.js';
import { startRetrying } from './start-retry.js';

const slow = () => new PodmanError('/bin/mkdir -p --: timed out after 10000 ms', undefined, '', true);

/** A clock that moves only when a try takes `tryMs` or the retry sleeps. */
function clock(tryMs: number) {
  let t = 0;
  const slept: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (slept.push(ms), (t += ms)), took: () => (t += tryMs), slept };
}

describe('startRetrying', () => {
  it('tries a start that timed out again, and answers with the try that worked', async () => {
    const c = clock(10_000);
    let tries = 0;
    const r = await startRetrying(async () => (c.took(), ++tries < 3 ? Promise.reject(slow()) : 'idle'), 's1', c);
    expect(r).toBe('idle');
    expect(tries).toBe(3);
    expect(c.slept).toEqual([1_000, 3_000]);
  });

  it('gives up once another try would begin past the budget, with the last failure', async () => {
    const c = clock(10_000);
    let tries = 0;
    await expect(startRetrying(async () => (c.took(), tries++, Promise.reject(slow())), 's1', c)).rejects.toThrow(/timed out/);
    // 10 s, +1 s, 10 s (21 s), +3 s, 10 s (34 s): a fourth would begin past 25 s.
    expect(tries).toBe(3);
  });

  it('does not try again after a failure that is not a timeout', async () => {
    const c = clock(0);
    let tries = 0;
    await expect(startRetrying(async () => (tries++, Promise.reject(new Error('no fork'))), 's1', c)).rejects.toThrow('no fork');
    await expect(startRetrying(async () => (tries++, Promise.reject(new PodmanError('exit 1', 1, 'x', false))), 's1', c)).rejects.toThrow('exit 1');
    expect(tries).toBe(2);
    expect(c.slept).toEqual([]);
  });
});
