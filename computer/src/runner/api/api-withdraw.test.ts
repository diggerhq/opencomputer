// SessionApi's turns.cancel on a steer (work: take back a queued message): the app's Edit and Remove on a
// waiting message take it back while the agent has not read it.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANN_CTX, assertEvent, openLog, tempSession } from '../../api/testing.js';
import type { JournalEvent } from '../../protocol.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

async function world() {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const rec: unknown[] = [];
  const t = T.fakeSession(rec);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {} });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const p = api.call(method, { sessionId: tmp.sessionId, ...params }, ANN_CTX);
    await t.settle();
    return p;
  };
  const events = (): JournalEvent[] => log.journal.read(0, 10_000);
  const of = (type: string) => events().filter((e) => e.type === type);
  return { T, t, rec, log, call, events, of };
}

const result = (o: { result?: unknown; error?: unknown }) => {
  expect(o.error).toBeUndefined();
  // biome-ignore lint/suspicious/noExplicitAny: results are read loosely in tests
  return o.result as Record<string, any>;
};

describe('SessionApi withdraw', () => {
  it('turns.cancel takes back a steer the agent has not read; once read, or when the harness says so, it is not cancellable', async () => {
    const w = await world();
    const a = result(await w.call('turns.send', { input: 'go' }));
    await w.t.feed(w.T.first(), ...w.T.tool('tu_1', 'Bash', { command: 'sleep 20' }));
    const m1 = 'tn_0000000000w1';
    expect(result(await w.call('turns.send', { input: 'BANANA', ifBusy: 'steer', turnId: m1 })).delivery).toBe('steered');
    const seq = w.of('message.received').at(-1)!.seq;
    const r = result(await w.call('turns.cancel', { turnId: m1 }));
    expect(r.turn.id).toBe(a.turn.id);
    expect(w.rec).toContainEqual({ harness: 'withdraw', v: m1 });
    expect(w.of('message.withdrawn').map((e) => [e.turnId, e.data])).toEqual([[a.turn.id, { messageSeq: seq, messageId: m1 }]]);
    expect(w.log.fold.turn(a.turn.id)?.steering ?? []).toHaveLength(0);
    // The withdrawn steer is never marked read.
    await w.t.feed(w.T.result('tu_1', ''), { t: 'request', phase: 'start' });
    expect(w.of('turn.steered')).toHaveLength(0);
    // Read: not cancellable.
    const m2 = 'tn_0000000000w2';
    await w.call('turns.send', { input: 'APPLE', ifBusy: 'steer', turnId: m2 });
    await w.t.feed({ t: 'request', phase: 'start' });
    expect((await w.call('turns.cancel', { turnId: m2 })).error).toMatchObject({ code: 'turn_not_cancellable' });
    // The harness found it already taken in.
    const m3 = 'tn_0000000000w3';
    await w.call('turns.send', { input: 'CHERRY', ifBusy: 'steer', turnId: m3 });
    w.t.h.withdrawable = false;
    expect((await w.call('turns.cancel', { turnId: m3 })).error).toMatchObject({ code: 'turn_not_cancellable' });
    expect(w.of('message.withdrawn')).toHaveLength(1);
    for (const e of w.events()) assertEvent(e);
  });

  it('a message sent now never stops a compaction: it steers, and only sessions.interrupt stops the turn', async () => {
    const w = await world();
    const a = result(await w.call('turns.send', { input: 'go' }));
    const start = { t: 'compaction', phase: 'start' } as const;
    await w.t.feed(w.T.first(), start, start); // the harness repeats its status
    expect(w.of('session.compaction_started').map((e) => e.turnId)).toEqual([a.turn.id]);
    expect(result(await w.call('turns.send', { input: 'now', ifBusy: 'interrupt' })).delivery).toBe('steered');
    expect(w.log.fold.turn(a.turn.id)?.status).toBe('running');
    await w.t.feed({ t: 'compaction', phase: 'end', before: 150_000 }, w.T.first(), start);
    expect(w.of('session.compaction_started')).toHaveLength(2);
    await w.call('sessions.interrupt');
    expect(w.rec).toContainEqual(expect.objectContaining({ harness: 'interrupt' }));
  });
});
