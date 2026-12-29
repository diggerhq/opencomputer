import { Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { mintId } from '../session-ids.js';
import { dispatch, idempotent, type WriteHandlers } from './read-methods.js';
import { METHODS } from './schema-methods.js';
import { Subagent } from './schema-objects.js';
import { ANN, ANN_CTX, askOf, openLog, subagentOf, tempSession } from './testing.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fresh(writes: WriteHandlers = {}) {
  const t = tempSession();
  const log = await openLog(t.file, t.sessionId);
  cleanups.push(t.cleanup, () => log.release());
  const call = dispatch(log, writes);
  const sid = t.sessionId;
  return { log, sid, call };
}

/** Results must decode against the method's result schema. */
const decodeResult = (method: keyof typeof METHODS, r: unknown) => Schema.decodeUnknownSync(METHODS[method].result as unknown as Schema.Codec<unknown, unknown>)(r);

describe('dispatch', () => {
  it('host.record: a writer that dies right after the event left it with its retry record, so the next one does not record it again', async () => {
    const { log, sid } = await fresh();
    const lost = { sessionId: sid, type: 'delivery.failed', data: { surfaceId: 'sf_0000000000000001', item: { kind: 'card', id: null }, code: 'invalid_blocks' } };
    const ctx = { ...ANN_CTX, idempotencyKey: 'card.1' };
    const dies = () => {
      throw new Error('died');
    };
    expect((await dispatch(log, {}, dies)('host.record', lost, ctx)).error?.code).toBe('internal');
    const { lastSeq } = log;
    await log.release();
    const again = await openLog(log.journal.file, sid);
    cleanups.push(() => again.release());
    expect(await dispatch(again, {})('host.record', lost, ctx)).toEqual({ result: { seq: lastSeq } });
    expect(again.lastSeq).toBe(lastSeq);
    again.append('terminal.closed', {}); // the file goes on after the two lines
    expect(again.hub.since(lastSeq - 1, 10).map((e) => e.type)).toEqual(['delivery.failed', 'terminal.closed']);
  });

  it('list cursors are blue\'s (base64url kind:seq:filter): an HTTP cursor continues here, another filter is invalid_cursor (review r2 P2-6)', async () => {
    const { log, sid, call } = await fresh();
    const t = mintId('tn');
    const asks = [0, 1, 2].map(() => askOf(sid, t));
    const seqs = asks.map((a) => log.append('ask.opened', { ask: a }, { turnId: t, actor: ANN }).seq);
    // blue's encodeCursor: btoa(`a:${seq}:${filter}`) made URL-safe, padding dropped.
    const blue = (kind: string, seq: number, filter: string) => btoa(`${kind}:${seq}:${filter}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const p1 = (await call('asks.list', { sessionId: sid, limit: 1 }, ANN_CTX)).result as { nextCursor: string };
    expect(p1.nextCursor).toBe(blue('a', seqs[2], 'open'));
    const fromHttp = (await call('asks.list', { sessionId: sid, cursor: blue('a', seqs[1], 'open') }, ANN_CTX)).result as { asks: { id: string }[] };
    expect(fromHttp.asks.map((a) => a.id)).toEqual([asks[0].id]);
    for (const [params, cursor] of [
      [{ status: 'all' }, p1.nextCursor], // made under `open`
      [{}, blue('s', seqs[2], 'open')], // another list's
    ] as const)
      expect((await call('asks.list', { sessionId: sid, ...params, cursor }, ANN_CTX)).error).toMatchObject({ code: 'invalid_cursor', status: 400, field: 'cursor' });
    const subs = await call('subagents.list', { sessionId: sid, status: 'all', cursor: blue('s', 1, 'running') }, ANN_CTX);
    expect(subs.error).toMatchObject({ code: 'invalid_cursor' });
  });

  it('subagents.list (running by default, or all) and subagents.get with the whole result from disk (084 perf fix 7)', async () => {
    const { log, sid, call } = await fresh();
    const t = mintId('tn');
    const a = subagentOf(sid, t);
    const b = subagentOf(sid, t);
    log.append('subagent.started', { subagent: a }, { turnId: t, actor: ANN });
    log.append('subagent.started', { subagent: b }, { turnId: t, actor: ANN });
    log.journal.keepResult(a.id, 'x'.repeat(20_000));
    log.append('subagent.ended', { subagent: { ...a, status: 'completed', result: 'x'.repeat(10), resultTruncated: true, endedAt: new Date().toISOString(), durationMs: 1 } }, { turnId: t, actor: ANN });
    const running = decodeResult('subagents.list', (await call('subagents.list', { sessionId: sid }, ANN_CTX)).result) as { subagents: { id: string }[] };
    expect(running.subagents.map((s) => s.id)).toEqual([b.id]);
    const all = (await call('subagents.list', { sessionId: sid, status: 'all' }, ANN_CTX)).result as { subagents: { id: string }[] };
    expect(all.subagents.map((s) => s.id)).toEqual([b.id, a.id]);
    const got = (await call('subagents.get', { sessionId: sid, subagentId: a.id }, ANN_CTX)).result as { subagent: { result: string; resultTruncated: boolean } };
    Schema.decodeUnknownSync(Subagent)(got.subagent);
    expect(got.subagent.result.length).toBe(20_000);
    expect(got.subagent.resultTruncated).toBe(false);
    expect((await call('subagents.get', { sessionId: sid, subagentId: b.id }, ANN_CTX)).result).toMatchObject({ subagent: { result: null } });
    // Another writer of the session (the host's, a new runner) reads the same file.
    await log.release();
    const again = await openLog(log.journal.file, sid, { redact: (x) => x.replaceAll('hunter2', '[secret]') });
    cleanups.push(() => again.release());
    const other = (await dispatch(again, {})('subagents.get', { sessionId: sid, subagentId: a.id }, ANN_CTX)).result as { subagent: { result: string } };
    expect(other.subagent.result.length).toBe(20_000);
    // A truncated result not on disk (its write failed, an older build): what the event carries.
    const c = subagentOf(sid, t);
    const d = subagentOf(sid, t);
    again.journal.keepResult(d.id, `${'z'.repeat(9000)} hunter2`); // redacted as events are
    again.append('subagent.ended', { subagent: { ...d, status: 'completed', result: 'z', resultTruncated: true, endedAt: new Date().toISOString(), durationMs: 1 } }, { turnId: t, actor: ANN });
    const kept = (await dispatch(again, {})('subagents.get', { sessionId: sid, subagentId: d.id }, ANN_CTX)).result as { subagent: { result: string } };
    expect(kept.subagent.result.endsWith(' [secret]')).toBe(true);
    again.append('subagent.ended', { subagent: { ...c, status: 'completed', result: 'y'.repeat(10), resultTruncated: true, endedAt: new Date().toISOString(), durationMs: 1 } }, { turnId: t, actor: ANN });
    expect((await dispatch(again, {})('subagents.get', { sessionId: sid, subagentId: c.id }, ANN_CTX)).result).toMatchObject({ subagent: { result: 'y'.repeat(10), resultTruncated: true } });
    expect((await call('subagents.get', { sessionId: sid, subagentId: mintId('sa') }, ANN_CTX)).error).toMatchObject({ code: 'subagent_not_found', status: 404 });
  });
});

describe('idempotency', () => {
  function sender() {
    let runs = 0;
    let fails = 0;
    const writes: WriteHandlers = {
      'turns.send': async (p, ctx) => {
        runs++;
        await new Promise((r) => setTimeout(r, 20));
        const t = mintId('tn');
        log().append('message.received', { input: p.input, ifBusy: p.ifBusy ?? 'queue', delivery: 'queued', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null }, { turnId: t, actor: ctx.actor });
        const e = log().append('turn.queued', { position: 1, trigger: 'message', subagentId: null }, { turnId: t, actor: ctx.actor });
        return { result: { turn: log().fold.turn(t), delivery: 'queued', duplicate: false, seq: e.seq } };
      },
      'sessions.update': () => {
        fails++;
        return { error: { code: 'nope', message: 'x', status: 409 } };
      },
    };
    let holder: Awaited<ReturnType<typeof fresh>> | undefined;
    const log = () => holder!.log;
    return { writes, runs: () => runs, fails: () => fails, set: (h: Awaited<ReturnType<typeof fresh>>) => (holder = h) };
  }

  it('a repeat returns the first result, current and marked duplicate; another body conflicts', async () => {
    const s = sender();
    const h = s.set(await fresh(s.writes));
    const ctx = { ...ANN_CTX, idempotencyKey: 'k1' };
    const first = (await h.call('turns.send', { sessionId: h.sid, input: 'hi' }, ctx)).result as { turn: { id: string; status: string }; duplicate: boolean };
    expect(first.duplicate).toBe(false);
    h.log.append('turn.started', { model: null, effort: null, mode: null, trigger: 'message', subagentId: null }, { turnId: first.turn.id, actor: ANN });
    // Same request (ifBusy defaulted) under the key in params: the same turn, as it is now.
    const again = (await h.call('turns.send', { sessionId: h.sid, input: 'hi', ifBusy: 'queue', idempotencyKey: 'k1' }, ANN_CTX)).result as typeof first;
    expect(again).toMatchObject({ duplicate: true, turn: { id: first.turn.id, status: 'running' } });
    expect(s.runs()).toBe(1);
    expect((await h.call('turns.send', { sessionId: h.sid, input: 'other' }, ctx)).error).toMatchObject({ code: 'idempotency_conflict', status: 409 });
    // Another member's key is its own.
    await h.call('turns.send', { sessionId: h.sid, input: 'hi' }, { ...ctx, member: 'usr_bob' });
    expect(s.runs()).toBe(2);
  });

  it('concurrent repeats wait for the first; failures are not recorded', async () => {
    const s = sender();
    const h = s.set(await fresh(s.writes));
    const ctx = { ...ANN_CTX, idempotencyKey: 'k2' };
    const [a, b] = await Promise.all([h.call('turns.send', { sessionId: h.sid, input: 'hi' }, ctx), h.call('turns.send', { sessionId: h.sid, input: 'hi' }, ctx)]);
    expect(s.runs()).toBe(1);
    expect((a.result as { turn: { id: string } }).turn.id).toBe((b.result as { turn: { id: string } }).turn.id);
    expect((b.result as { duplicate: boolean }).duplicate).toBe(true);
    const u = { ...ANN_CTX, idempotencyKey: 'k3' };
    expect((await h.call('sessions.update', { sessionId: h.sid, title: 't' }, u)).error?.code).toBe('nope');
    expect((await h.call('sessions.update', { sessionId: h.sid, title: 't' }, u)).error?.code).toBe('nope');
    expect(s.fails()).toBe(2);
  });

  it('the record survives a reopen', async () => {
    const s = sender();
    const t = tempSession();
    cleanups.push(t.cleanup);
    const a = await openLog(t.file, t.sessionId);
    s.set({ log: a, sid: t.sessionId, call: dispatch(a, s.writes) });
    const ctx = { ...ANN_CTX, idempotencyKey: 'k4' };
    const first = (await dispatch(a, s.writes)('turns.send', { sessionId: t.sessionId, input: 'hi' }, ctx)).result as { turn: { id: string } };
    await a.release();
    const b = await openLog(t.file, t.sessionId, { lastSeq: a.lastSeq });
    cleanups.push(() => b.release());
    s.set({ log: b, sid: t.sessionId, call: dispatch(b, s.writes) });
    const again = (await dispatch(b, s.writes)('turns.send', { sessionId: t.sessionId, input: 'hi' }, ctx)).result as { turn: { id: string }; duplicate: boolean };
    expect(again).toMatchObject({ duplicate: true, turn: { id: first.turn.id } });
    expect(s.runs()).toBe(1);
  });

  // The release before protocol 9 hashed the Slack message or press with the params (`slack`); 9 has it beside them, as
  // the gateway's `input`. A request one release took is redelivered to the other when its answer was lost at the rollout.
  it('a Slack command, press or message taken by the release before 9 is the same request at 9, and the reverse', async () => {
    let runs = 0;
    const none = { turn: null, delivery: 'none', duplicate: false, seq: 0 };
    const h = await fresh({ 'turns.send': () => (runs++, { result: none }), 'asks.answer': () => (runs++, { result: { ask: null, seq: 0 } }) });
    const atEight = (method: 'turns.send' | 'asks.answer', params: Record<string, unknown>, key: string) =>
      idempotent(h.log, method, params, { ...ANN_CTX, idempotencyKey: key }, async () => (runs++, { result: method === 'turns.send' ? none : { ask: null, seq: 0 } }));
    const turn = { userId: 'U1', ts: '1.2', mentioned: true };
    const press = { userId: 'U1', value: 'allow' };
    const askId = mintId('ak');
    const tn = mintId('tn');
    // A command that started no turn (nothing in the log says it was taken), then a press.
    await atEight('turns.send', { sessionId: h.sid, input: '!model opus', turnId: tn, slack: turn }, 'c1');
    await atEight('asks.answer', { sessionId: h.sid, askId, slack: press }, 'p1');
    expect(runs).toBe(2);
    const command = await h.call('turns.send', { sessionId: h.sid, input: '!model opus', turnId: tn }, { ...ANN_CTX, idempotencyKey: 'c1', input: { authority: 'owner', as: 'slack-turn', turn } });
    expect(command.result).toMatchObject({ delivery: 'none', duplicate: true });
    const pressed = await h.call('asks.answer', { sessionId: h.sid, askId }, { ...ANN_CTX, idempotencyKey: 'p1', input: { authority: 'owner', as: 'slack-press', press } });
    expect(pressed.error).toBeUndefined();
    expect(runs).toBe(2);
    // Taken at 9, redelivered to the release before (a rollback).
    await h.call('asks.answer', { sessionId: h.sid, askId }, { ...ANN_CTX, idempotencyKey: 'p2', input: { authority: 'driver', as: 'slack-press', press } });
    expect(runs).toBe(3);
    await atEight('asks.answer', { sessionId: h.sid, askId, slack: press }, 'p2');
    expect(runs).toBe(3);
    // Another press under the key is another request.
    const other = await h.call('asks.answer', { sessionId: h.sid, askId }, { ...ANN_CTX, idempotencyKey: 'p1', input: { authority: 'owner', as: 'slack-press', press: { ...press, value: 'deny' } } });
    expect(other.error).toMatchObject({ code: 'idempotency_conflict' });
  });
});
