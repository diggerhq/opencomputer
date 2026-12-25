import { describe, expect, it } from 'vitest';
import { startGate } from './start-gate.js';

/** A gate on a fake clock: `sleep` moves time on instead of waiting. */
function fake(o: { settleMs?: number; maxWaitMs?: number } = {}) {
  let t = 1_000_000;
  const gate = startGate({ ...o, pollMs: 100, now: () => t, sleep: async (ms) => void (t += ms) });
  return { gate, advance: (ms: number) => void (t += ms), now: () => t };
}

describe('start gate (background disk work yields to thread starts)', () => {
  it('does not wait when no start ran', async () => {
    const { gate, now } = fake();
    const t0 = now();
    expect(await gate.quiet()).toBe(false);
    expect(now()).toBe(t0);
  });

  it('waits while a start is in flight, and for the settle time after it ends', async () => {
    const { gate, now } = fake({ settleMs: 3_000 });
    let release!: () => void;
    const started = gate.during(() => new Promise<void>((r) => (release = r)));
    expect(gate.inFlight).toBe(1);
    const t0 = now();
    // The start ends after 2 s of the background's waiting.
    const quiet = gate.quiet();
    await Promise.resolve();
    release();
    await started;
    expect(await quiet).toBe(true);
    expect(gate.inFlight).toBe(0);
    expect(now() - t0).toBeGreaterThanOrEqual(3_000);
  });

  it('counts a start that failed as ended', async () => {
    const { gate, advance } = fake({ settleMs: 1_000 });
    await expect(gate.during(async () => { throw new Error('mkdir timed out'); })).rejects.toThrow('mkdir timed out');
    expect(gate.inFlight).toBe(0);
    advance(1_000);
    expect(await gate.quiet()).toBe(false);
  });

  it('waits at most maxWaitMs, so a host that always starts still does its housekeeping', async () => {
    const { gate, now } = fake({ maxWaitMs: 60_000 });
    void gate.during(() => new Promise(() => {})); // never ends
    const t0 = now();
    expect(await gate.quiet()).toBe(true);
    expect(now() - t0).toBeGreaterThanOrEqual(60_000);
    expect(now() - t0).toBeLessThan(61_000);
  });
});
