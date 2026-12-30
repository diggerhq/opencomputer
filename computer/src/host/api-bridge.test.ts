import { describe, expect, it, vi } from 'vitest';
import type { CallContext, CallOutcome, SubscribeOptions } from '../api/writer.js';
import type { HostToGateway } from '../gateway-protocol.js';
import type { ApiActor, JournalEvent } from '../protocol.js';
import { apiBridge, type WriterPort } from './api-bridge.js';

const S = 'cs_0000000000000000';
const actor: ApiActor = { id: 'usr_1', name: 'Ada', via: 'api', client: null };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** A writer with a journal in memory; `lag` delays its stream behind its call results, as a runner's socket may. */
function fakeWriter(o: { lag?: number } = {}) {
  const journal: JournalEvent[] = [];
  const subs = new Set<SubscribeOptions>();
  const calls: { method: string; params: unknown }[] = [];
  const contexts: CallContext[] = [];
  const append = (type: string) => {
    const e: JournalEvent = { id: `ev_${journal.length}`, seq: journal.length + 1, createdAt: '', sessionId: S, turnId: null, type, actor: null, data: { pad: 'x'.repeat(200) } };
    journal.push(e);
    for (const s of subs) (o.lag ? setTimeout(() => s.onEvent(e), o.lag) : s.onEvent(e));
    return e;
  };
  const port: WriterPort = {
    async call(method, params, ctx): Promise<CallOutcome> {
      calls.push({ method, params });
      contexts.push(ctx);
      if (method === 'turns.send') {
        append('message.received');
        const e = append('turn.queued');
        return { result: { delivery: 'queued', seq: e.seq } };
      }
      return { result: { ok: true } };
    },
    async subscribe(so) {
      for (const e of journal) if (e.seq > (so.after ?? journal.length)) so.onEvent(e);
      subs.add(so);
      return { attached: { session: {}, after: so.after ?? 0, lastSeq: journal.length, epoch: 1 }, ack() {}, close: () => subs.delete(so) };
    },
  };
  return { journal, subs, calls, contexts, append, port };
}

function gateway() {
  const sent: HostToGateway[] = [];
  let open = true;
  return {
    sent,
    set open(v: boolean) {
      open = v;
    },
    send: (m: HostToGateway) => (open ? (sent.push(m), true) : false),
    journal: () => sent.flatMap((m) => (m.t === 'journal' ? m.events.map((e) => e.seq) : [])),
  };
}

const frame = (id: string, method: string, params: unknown = {}) =>
  ({ t: 'api', id, sessionId: S, method, params, actor, member: 'usr_1' }) as const;

describe('apiBridge', () => {
  it('answers an api frame from the writer, after the journal frames holding its events', async () => {
    const w = fakeWriter({ lag: 5 });
    const g = gateway();
    const b = apiBridge({ send: g.send, writer: async () => w.port, disk: () => [], flushMs: 10_000 });
    b.open(S, 1, 0);
    await b.follow(S);
    await b.api(frame('a1', 'turns.send', { input: 'hi' }));
    expect(w.calls[0]).toEqual({ method: 'turns.send', params: { input: 'hi', sessionId: S } });
    const kinds = g.sent.map((m) => m.t);
    expect(kinds).toEqual(['journal', 'api-result']);
    expect(g.journal()).toEqual([1, 2]);
    expect(g.sent[1]).toEqual({ t: 'api-result', id: 'a1', result: { delivery: 'queued', seq: 2 } });
    b.stop();
  });

  it.each(['attachment.shared', 'card.posted', 'ask.opened', 'turn.completed'])('sends %s at once, with what waited before it, and holds a tool event for the batch', async (type) => {
    const w = fakeWriter();
    const g = gateway();
    const b = apiBridge({ send: g.send, writer: async () => w.port, disk: () => [], flushMs: 10_000 });
    b.open(S, 1, 0);
    await b.follow(S);
    w.append('tool.started');
    await tick();
    expect(g.journal()).toEqual([]);
    w.append(type);
    await tick();
    expect(g.journal()).toEqual([1, 2]);
    b.stop();
  });

  it('the platform records what a surface could not show, and no event of the host\'s own', async () => {
    const w = fakeWriter();
    const g = gateway();
    const b = apiBridge({ send: g.send, writer: async () => w.port, disk: () => [], flushMs: 10_000 });
    b.open(S, 1, 0);
    await b.api(frame('a1', 'host.record', { type: 'terminal.opened', data: {} }));
    expect(w.calls).toEqual([]);
    expect(g.sent.at(-1)).toMatchObject({ t: 'api-result', id: 'a1', error: { code: 'invalid_request' } });
    await b.api(frame('a2', 'host.record', { type: 'delivery.failed', data: {} }));
    expect(w.calls).toMatchObject([{ method: 'host.record', params: { type: 'delivery.failed', sessionId: S } }]);
    b.stop();
  });

  it('calls one session in arrival order even when finding its writer takes time', async () => {
    const w = fakeWriter();
    const g = gateway();
    let first = true;
    const b = apiBridge({
      send: g.send, disk: () => [],
      writer: async () => {
        if (first) (first = false), await tick(20);
        return w.port;
      },
    });
    await Promise.all([b.api(frame('a1', 'sessions.get')), b.api(frame('a2', 'turns.get', { turnId: 'tn_000000000000' }))]);
    expect(w.calls.map((c) => c.method)).toEqual(['sessions.get', 'turns.get']);
    b.stop();
  });

  it('lets live progress out before boot replay on reconnect and still serves backlog under pressure', async () => {
    const old = 'cs_0000000000000001';
    const w = fakeWriter();
    const g = gateway();
    const history = { ...fakeWriter().append('turn.completed'), sessionId: old };
    let full = true;
    vi.useFakeTimers();
    const b = apiBridge({
      writer: async () => w.port, disk: () => [history], buffered: () => (full ? 2 : 0), holdBytes: 1,
      send: (m) => { full = true; return g.send(m); },
    });
    try {
      b.backlog(old, 1, 1);
      b.open(S, 1, 0);
      await b.follow(S);
      w.append('tool.started');
      b.relinked();
      expect(g.sent).toEqual([]);
      full = false;
      vi.advanceTimersByTime(100);
      expect(g.sent).toMatchObject([{ t: 'journal', sessionId: S, events: [{ seq: 1 }] }]);
      w.append('tool.completed');
      full = false;
      vi.advanceTimersByTime(100);
      expect(g.sent[1]).toMatchObject({ sessionId: old, events: [{ seq: 1 }] });
      full = false;
      vi.advanceTimersByTime(100);
      expect(g.sent[2]).toMatchObject({ sessionId: S, events: [{ seq: 2 }] });
      expect(g.sent).toHaveLength(3);
    } finally {
      b.stop();
      vi.useRealTimers();
    }
  });

  it('drains backlog under a live writer that fills the socket every time, and a single-session flush takes no turn', async () => {
    const olds = ['cs_0000000000000001', 'cs_0000000000000002', 'cs_0000000000000003'];
    const w = fakeWriter();
    const g = gateway();
    let full = false;
    vi.useFakeTimers();
    const b = apiBridge({
      writer: async () => w.port, buffered: () => (full ? 2 : 0), holdBytes: 1,
      disk: (sessionId) => [{ ...fakeWriter().append('turn.completed'), sessionId }],
      send: (m) => { full = true; return g.send(m); },
    });
    const pass = () => { full = false; vi.advanceTimersByTime(100); };
    try {
      for (const old of olds) b.backlog(old, 1, 1);
      b.open(S, 1, 0);
      await b.follow(S);
      // The writer never stops: an event before every pass, and each frame sent fills the socket.
      for (let n = 0; n < 6; n++) {
        w.append('tool.started');
        pass();
      }
      expect(g.sent.map((m) => (m as { sessionId: string }).sessionId)).toEqual([S, olds[0], S, olds[1], S, olds[2]]);
      // Its own flush (a turn's end) goes as before and does not use up the writer's turn: the next pass is still its.
      w.append('tool.started');
      full = false;
      w.append('turn.completed');
      expect(g.sent).toHaveLength(7);
      expect(g.journal().slice(-3)).toEqual([6, 7, 8]);
      b.backlog('cs_0000000000000004', 1, 1);
      w.append('tool.started');
      pass();
      expect(g.sent[7]).toMatchObject({ sessionId: S, events: [{ seq: 9 }] });
      pass();
      expect(g.sent[8]).toMatchObject({ sessionId: 'cs_0000000000000004' });
    } finally {
      b.stop();
      vi.useRealTimers();
    }
  });

  it('resends from the last journal-ack after a reconnect, and nothing the DO acked', async () => {
    const w = fakeWriter();
    const g = gateway();
    const b = apiBridge({ send: g.send, writer: async () => w.port, disk: () => [], flushMs: 1 });
    b.open(S, 1, 0);
    await b.follow(S);
    for (let i = 0; i < 4; i++) w.append('turn.completed');
    expect(g.journal()).toEqual([1, 2, 3, 4]);
    b.ack({ t: 'journal-ack', sessionId: S, epoch: 1, seq: 2 });
    b.ack({ t: 'journal-ack', sessionId: S, epoch: 0, seq: 4 }); // a stale epoch's ack is ignored
    g.open = false;
    w.append('turn.completed'); // lost with the link
    g.open = true;
    g.sent.length = 0;
    b.relinked();
    expect(g.journal()).toEqual([3, 4, 5]);
    b.stop();
  });

  it('holds the deltas that come before the epoch of their writer, and sends none twice when it follows again', async () => {
    const w = fakeWriter();
    const g = gateway();
    w.append('turn.started');
    // As a runner's socket may: the replay and the catch-up are heard before `subscribe` resolves.
    const port: WriterPort = {
      ...w.port,
      async subscribe(so) {
        const r = await w.port.subscribe(so);
        if ('error' in r) return r;
        so.onDelta?.({ sessionId: S, type: 'message.delta', turnId: 'tn_1', data: { blockId: 'b1', text: 'so far' } });
        await tick(60); // longer than a merge
        return { ...r, attached: { ...r.attached, epoch: 2 } };
      },
    };
    const b = apiBridge({ send: g.send, writer: async () => port, disk: () => [], flushMs: 1 });
    b.open(S, 1, 0); // the mirror knows epoch 1; the writer has adopted 2, so the bridge follows it again
    b.watch(S, Date.now() + 10_000);
    await b.follow(S);
    expect(b.openBlocks(S)).toBe('unavailable');
    await tick(150);
    const deltas = g.sent.flatMap((m) => (m.t === 'delta' ? [m] : []));
    expect(deltas.map((m) => [m.epoch, m.deltas.map((d) => (d.data as { text: string }).text)])).toEqual([[2, ['so far']]]);
    expect(deltas[0]?.deltas[0]).toHaveProperty('afterSeq', 1);
    expect(b.openBlocks(S)).toMatchObject({ epoch: 2, afterSeq: 1, blocks: [{ data: { text: 'so far' }, whole: true }] });
    b.stop();
  });
  it('sends a session\'s journal batch before a delta that names an event still in it', async () => {
    const w = fakeWriter();
    const g = gateway();
    const b = apiBridge({ send: g.send, writer: async () => w.port, disk: () => [], flushMs: 10_000 });
    b.open(S, 1, 0);
    b.watch(S, Date.now() + 10_000);
    await b.follow(S);
    w.append('turn.started'); // not urgent: it waits for the batch's timer
    expect(g.journal()).toEqual([]);
    for (const s of w.subs) s.onDelta?.({ sessionId: S, type: 'message.delta', turnId: 'tn_1', data: { blockId: 'b1', text: 'hello' } });
    await tick(150);
    expect(g.sent.map((m) => (m.t === 'journal' ? ['journal', m.events.map((e) => e.seq)] : m.t === 'delta' ? ['delta', m.deltas.map((d) => d.afterSeq)] : [m.t]))).toEqual([
      ['journal', [1]],
      ['delta', [1]],
    ]);
    // A delta that names nothing unsent sends no journal frame.
    for (const s of w.subs) s.onDelta?.({ sessionId: S, type: 'message.delta', turnId: 'tn_1', data: { blockId: 'b1', text: ' again' } });
    await tick(150);
    expect(g.sent.filter((m) => m.t === 'journal')).toHaveLength(1);
    b.stop();
  });
});
