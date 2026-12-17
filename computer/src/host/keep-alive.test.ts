import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostToGateway, JournalEvent } from '../protocol.js';
import { apiBridge, type WriterPort } from './api-bridge.js';
import { KEEP_ALIVE_MS, keepAlive } from './keep-alive.js';

const S = 'cs_0000000000000000';
let seq = 0;
const ev = (type: string, data: unknown = {}, sessionId = S): JournalEvent => ({ id: `ev_${++seq}`, seq, createdAt: '', sessionId, turnId: 'tn_1', type, actor: null, data });

describe('keepAlive', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    seq = 0;
  });
  afterEach(() => vi.useRealTimers());

  it('sends while a tool call is open and the journal is silent, and stops when the call closes', () => {
    const sent: string[] = [];
    const k = keepAlive({ send: (id) => sent.push(id) });
    k.event(S, ev('turn.started'));
    vi.advanceTimersByTime(3 * KEEP_ALIVE_MS);
    expect(sent).toEqual([]); // no call open: the model's own silence is not vouched for
    k.event(S, ev('tool.started', { callId: 'c1' }));
    vi.advanceTimersByTime(KEEP_ALIVE_MS - 1);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([S]);
    vi.advanceTimersByTime(2 * KEEP_ALIVE_MS);
    expect(sent).toEqual([S, S, S]);
    k.event(S, ev('tool.completed', { callId: 'c1' }));
    vi.advanceTimersByTime(3 * KEEP_ALIVE_MS);
    expect(sent).toHaveLength(3);
    k.stop();
  });

  it('waits a full interval after any journal event, and counts every open call', () => {
    const sent: string[] = [];
    const k = keepAlive({ send: (id) => sent.push(id), everyMs: 100 });
    k.event(S, ev('tool.started', { callId: 'c1' }));
    k.event(S, ev('tool.started', { callId: 'c2' }));
    vi.advanceTimersByTime(80);
    k.event(S, ev('message.completed')); // an event is its own sign of life
    vi.advanceTimersByTime(80);
    expect(sent).toEqual([]);
    k.event(S, ev('tool.failed', { callId: 'c1' }));
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([S]); // c2 is still open
    k.stop();
  });

  it('stops at the turn end and when the writer is lost, per session', () => {
    const sent: string[] = [];
    const other = 'cs_0000000000000001';
    const k = keepAlive({ send: (id) => sent.push(id), everyMs: 100 });
    k.event(S, ev('tool.started', { callId: 'c1' }));
    k.event(other, ev('tool.started', { callId: 'c1' }, other));
    k.event(S, ev('turn.failed'));
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([other]);
    k.forget(other);
    vi.advanceTimersByTime(300);
    expect(sent).toEqual([other]);
    k.stop();
  });
});

describe('apiBridge keep-alive', () => {
  it('sends a keep-alive frame under the mirror epoch while a mirrored tool call is open', async () => {
    const sent: HostToGateway[] = [];
    let onEvent: ((e: JournalEvent) => void) | undefined;
    const port: WriterPort = {
      call: async () => ({ result: {} }),
      async subscribe(so) {
        onEvent = so.onEvent;
        return { attached: { session: {}, after: 0, lastSeq: 0, epoch: 2 }, ack() {}, close() {} };
      },
    };
    const b = apiBridge({ send: (m) => (sent.push(m), true), writer: async () => port, disk: () => [], flushMs: 1, keepAliveMs: 20 });
    b.open(S, 2, 0);
    await b.follow(S);
    const frames = () => sent.filter((m) => m.t === 'keep-alive');
    seq = 0;
    onEvent!(ev('turn.started'));
    onEvent!(ev('tool.started', { callId: 'c1' }));
    // Polled, not a fixed wait: under a loaded suite the timers run late.
    await vi.waitFor(() => expect(frames().length).toBeGreaterThanOrEqual(2), { timeout: 5000, interval: 10 });
    expect(frames()[0]).toEqual({ t: 'keep-alive', sessionId: S, epoch: 2 });
    onEvent!(ev('tool.completed', { callId: 'c1' }));
    const after = frames().length;
    await new Promise((r) => setTimeout(r, 60));
    expect(frames()).toHaveLength(after);
    b.stop();
  });
});
