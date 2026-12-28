import { afterEach, describe, expect, it } from 'vitest';
import type { JournalDelta, JournalEvent } from '../protocol.js';
import { assertEvent, openLog, tempSession, turn } from './testing.js';
import type { DetachReason } from './writer.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fresh() {
  const t = tempSession();
  const log = await openLog(t.file, t.sessionId);
  cleanups.push(t.cleanup, () => log.release());
  return { ...t, log };
}

function collector(o: { after?: number; tailTurns?: number; deltas?: boolean; mirror?: boolean; writable?: () => boolean } = {}) {
  const events: JournalEvent[] = [];
  const deltas: JournalDelta[] = [];
  const detached: DetachReason[] = [];
  return {
    events,
    deltas,
    detached,
    sink: {
      deltas: o.deltas ?? true,
      after: o.after,
      tailTurns: o.tailTurns,
      writable: o.writable,
      mirror: o.mirror,
      onEvent: (e: JournalEvent) => events.push(e),
      onDelta: (d: JournalDelta) => deltas.push(d),
      onDetached: (r: DetachReason) => detached.push(r),
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('Hub via SessionLog', () => {
  it('replays after a cursor, then live, once each and in order', async () => {
    const { log } = await fresh();
    turn(log);
    turn(log);
    const c = collector({ after: 2 });
    const sub = log.subscribe(c.sink);
    if ('error' in sub) throw new Error('subscribe failed');
    expect(sub.attached).toMatchObject({ after: 2, lastSeq: 8, epoch: 1 });
    expect(c.events).toEqual([]); // events follow the result on a microtask
    await tick();
    turn(log);
    expect(c.events.map((e) => e.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    for (const e of c.events) assertEvent(e);
  });

  it('holds events while the sink is not writable, and pump sends them', async () => {
    const { log } = await fresh();
    let open = false;
    const c = collector({ after: 0, writable: () => open });
    const sub = log.subscribe(c.sink);
    if ('error' in sub) throw new Error('subscribe failed');
    turn(log);
    await tick();
    expect(c.events).toEqual([]);
    open = true;
    sub.pump();
    expect(c.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it('replaces a state by the next one or the first text, each after what it followed', async () => {
    const { log } = await fresh();
    let open = true;
    const c = collector({ writable: () => open });
    const sub = log.subscribe(c.sink);
    if ('error' in sub) throw new Error('subscribe failed');
    await tick();
    open = false;
    const says = (type: string, data: object) => log.delta({ type, turnId: 'tn_1', data });
    says('model.responding', { contextTokens: 10 });
    says('reasoning.started', { blockId: 'b1' });
    says('reasoning.delta', { blockId: 'b1', text: 'so' });
    says('reasoning.delta', { blockId: 'b1', text: ' far' });
    says('tool.preparing', { callId: 'c1', lines: 1 });
    says('tool.preparing', { callId: 'c1', lines: 2 });
    says('model.responding', { contextTokens: 20 });
    const want = [
      ['reasoning.delta', { blockId: 'b1', text: 'so far' }],
      ['tool.preparing', { callId: 'c1', lines: 2 }],
      ['model.responding', { contextTokens: 20 }],
    ];
    open = true;
    sub.pump();
    expect(c.deltas.map((d) => [d.type, d.data])).toEqual(want);

    const late = collector();
    log.subscribe(late.sink);
    await tick();
    expect(late.deltas.map((d) => [d.type, d.data])).toEqual(want);

    log.append('turn.completed', {}, { turnId: 'tn_1' });
    const after = collector();
    log.subscribe(after.sink);
    says('model.responding', { contextTokens: 30 }); // its turn is over
    await tick();
    expect(after.deltas).toEqual([]);
  });
});

it('a slow mirror and a reconnect see only open blocks, even with a late start or a repeated compaction', async () => {
  const { log } = await fresh();
  let open = true;
  const mirror = collector({ mirror: true, writable: () => open });
  const sub = log.subscribe(mirror.sink);
  if ('error' in sub) throw new Error('subscribe failed');
  await tick();
  open = false;
  const turnId = 'tn_1';
  const started = { type: 'reasoning.started', turnId, data: { blockId: 'r' } };
  log.delta(started);
  log.append('reasoning.completed', { blockId: 'r', text: 'done' }, { turnId });
  log.delta(started);
  log.append('message.completed', { blockId: 'm', text: 'done' }, { turnId });
  log.delta({ type: 'message.delta', turnId, data: { blockId: 'm', text: 'late' } });
  log.delta({ type: 'tool.preparing', turnId, data: { callId: 'c' } });
  log.append('tool.started', { callId: 'c', toolName: 'Read' }, { turnId });
  log.delta({ type: 'session.compacting', turnId: null, data: {} });
  log.append('session.compacted', {});
  open = true;
  sub.pump();
  expect(mirror.deltas).toEqual([]);
  log.delta({ type: 'tool.delta', turnId, data: { callId: 'c', text: 'out' } });
  log.delta({ type: 'session.compacting', turnId, data: {} });
  const again = collector({ mirror: true });
  log.subscribe(again.sink);
  await tick();
  expect(again.deltas.map((d) => d.type)).toEqual(['tool.delta', 'session.compacting']);
});

it('keeps a reentrant completion ahead of queued previews on a writable mirror', async () => {
  const { log } = await fresh();
  const c = collector({ mirror: true });
  const turnId = 'tn_1';
  const start = { type: 'reasoning.started', turnId, data: { blockId: 'r' } };
  log.subscribe({
    ...c.sink,
    onDelta(d) {
      c.deltas.push(d);
      if (d.type !== 'reasoning.started') return;
      log.delta({ ...start, type: 'reasoning.delta', data: { blockId: 'r', text: 'one' } });
      log.append('reasoning.completed', { blockId: 'r', text: 'one' }, { turnId });
    },
  });
  await tick();
  log.delta(start);
  expect(c.events.map((e) => e.type)).toEqual(['reasoning.completed']);
  expect(c.deltas.map((d) => d.type)).toEqual(['reasoning.started']);
});
