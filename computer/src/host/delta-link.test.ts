// The two recovery traces of design 029, 4.3.1.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JournalDelta, JournalEvent } from '../protocol.js';
import { type DeltaFrame, deltaLink, MERGE_MS } from './delta-link.js';

const S = 'cs_0000000000000000';
const text = (t: string, blockId = 'b1') => ({ sessionId: S, type: 'message.delta', turnId: 'tn_1', data: { blockId, text: t } }) satisfies JournalDelta;
const tool = (t: string) => ({ sessionId: S, type: 'tool.delta', turnId: 'tn_1', data: { callId: 't1', text: t } }) satisfies JournalDelta;
const event = (type: string, data: unknown) => ({ id: 'ev', seq: 1, createdAt: '', sessionId: S, turnId: 'tn_1', type, actor: null, data }) as JournalEvent;

describe('deltaLink', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function link(keepBytes?: number) {
    const sent: DeltaFrame[] = [];
    return { sent, l: deltaLink({ send: (m) => (sent.push(m), true), buffered: () => 0, holdBytes: 1, ...(keepBytes ? { keepBytes } : {}) }) };
  }

  it('gives merged text the highest dependency, and its own epoch or none', () => {
    const { l, sent } = link();
    l.watch(S, Infinity);
    l.delta(S, text('early'), 0); // no writer attached: nobody's text
    l.attach(S, { epoch: 1, lastSeq: 4 });
    l.delta(S, text('A'), 4);
    l.delta(S, text('B'), 6);
    vi.advanceTimersByTime(MERGE_MS);
    expect(sent).toMatchObject([{ epoch: 1, deltas: [{ data: { text: 'AB' }, offset: 0, afterSeq: 6 }] }]);

    l.delta(S, text('C'), 6); // waits for its frame when the writer is replaced
    l.reset(S);
    l.attach(S, { epoch: 2, lastSeq: 7 });
    l.block(S, 'b1');
    vi.advanceTimersByTime(MERGE_MS);
    expect(sent).toHaveLength(1);

    l.delta(S, text('ABC'), 7); // the new writer's catch-up
    l.block(S, 'b1');
    expect(sent[1]).toMatchObject({ epoch: 2, deltas: [{ data: { text: 'ABC' }, whole: true, afterSeq: 7 }] });
  });

  it('tells every open block to a viewer that joined after the last fragment', () => {
    const { l, sent } = link(8);
    expect(l.openBlocks(S, 0)).toBe('unavailable');
    l.attach(S, { epoch: 1, lastSeq: 4 });
    expect(l.openBlocks(S, 3)).toBe('unavailable'); // still replaying
    expect(l.openBlocks(S, 4)).toEqual({ epoch: 1, afterSeq: 4, blocks: [] });

    l.delta(S, text('whole'), 4); // nobody watches
    l.delta(S, text('too long to keep', 'b2'), 4);
    l.delta(S, tool('tail'), 4);
    const b = (type: string, data: object, offset: number, whole: boolean) => ({ type, turnId: 'tn_1', data, offset, whole });
    expect(l.openBlocks(S, 5)).toEqual({
      epoch: 1,
      afterSeq: 5,
      blocks: [
        b('message.delta', { blockId: 'b1', text: 'whole' }, 0, true),
        b('message.delta', { blockId: 'b2', text: '' }, 16, false),
        b('tool.delta', { callId: 't1', text: 'tail' }, 0, false),
      ],
    });
    expect(sent).toEqual([]);

    l.event(S, event('message.completed', { blockId: 'b1' }));
    const after = l.openBlocks(S, 6);
    expect(after !== 'unavailable' && after.blocks.map((x) => x.data.blockId ?? x.data.callId)).toEqual(['b2', 't1']);
    l.reset(S);
    expect(l.openBlocks(S, 6)).toBe('unavailable');
  });

  it('sends a state as it is, and the first text after it as a block that begins', () => {
    const { l, sent } = link();
    l.watch(S, Infinity);
    l.attach(S, { epoch: 1, lastSeq: 0 });
    const d = (type: string, data: object): JournalDelta => ({ sessionId: S, type, turnId: 'tn_1', data });
    l.delta(S, d('model.responding', { contextTokens: 10 }), 0);
    l.delta(S, d('reasoning.started', { blockId: 'b1' }), 0);
    vi.advanceTimersByTime(MERGE_MS);
    l.delta(S, d('reasoning.delta', { blockId: 'b1', text: 'so' }), 0);
    l.delta(S, d('model.responding', { contextTokens: 20 }), 1);
    l.delta(S, d('reasoning.delta', { blockId: 'b1', text: ' far' }), 1);
    vi.advanceTimersByTime(MERGE_MS);
    const at = (type: string, data: object, afterSeq: number) => ({ sessionId: S, type, turnId: 'tn_1', data, offset: 0, afterSeq, whole: true });
    expect(sent.map((f) => f.deltas)).toEqual([
      [at('model.responding', { contextTokens: 10 }, 0), at('reasoning.started', { blockId: 'b1' }, 0)],
      [at('reasoning.delta', { blockId: 'b1', text: 'so far' }, 1), at('model.responding', { contextTokens: 20 }, 1)],
    ]);
    l.event(S, event('turn.completed', {}));
    expect(l.openBlocks(S, 1)).toMatchObject({ blocks: [] });
  });

  it.each([false, true])('preserves text offsets and catch-up across runner versions (start records: %s)', (starts) => {
    const { l, sent } = link();
    l.watch(S, Infinity);
    l.attach(S, { epoch: 1, lastSeq: 0 });
    const reason = (part: string) => ({ ...text(part, 'r'), type: 'reasoning.delta' });
    if (starts) l.delta(S, { ...reason(''), type: 'reasoning.started', data: { blockId: 'r' } }, 0);
    l.delta(S, text('answer'), 0);
    l.delta(S, reason('A'), 0);
    vi.advanceTimersByTime(MERGE_MS);
    l.delta(S, reason('B'), 1);
    vi.advanceTimersByTime(MERGE_MS);
    expect(sent[0].deltas).toMatchObject([
      { type: 'message.delta', data: { text: 'answer' } },
      { type: 'reasoning.delta', offset: 0, whole: true, data: { text: 'A' } },
    ]);
    expect(sent[1].deltas).toMatchObject([{ type: 'reasoning.delta', offset: 1, data: { text: 'B' } }]);
    l.reset(S);
    l.attach(S, { epoch: 2, lastSeq: 1 });
    l.delta(S, reason('AB'), 1);
    expect(l.openBlocks(S, 1)).toMatchObject({ blocks: [{ type: 'reasoning.delta', data: { text: 'AB' }, whole: true }] });
  });

  it('retires pending preparation and compaction before a frame or catch-up can contradict the journal', () => {
    const { l, sent } = link();
    l.watch(S, Infinity);
    l.attach(S, { epoch: 1, lastSeq: 0 });
    l.delta(S, { ...tool(''), type: 'tool.preparing', data: { callId: 't1' } }, 0);
    l.event(S, event('tool.started', { callId: 't1' }));
    // An older runner's catch-up can still have this after the journal replay.
    l.delta(S, { ...tool(''), type: 'tool.preparing', data: { callId: 't1' } }, 1);
    l.event(S, event('reasoning.completed', { blockId: 'b1' }));
    l.delta(S, { ...text(''), type: 'reasoning.started', data: { blockId: 'b1' } }, 1);
    l.delta(S, { ...text(''), type: 'session.compacting', data: {} }, 1);
    l.event(S, event('session.compacted', {}));
    vi.advanceTimersByTime(MERGE_MS);
    expect(sent).toEqual([]);
    expect(l.openBlocks(S, 2)).toMatchObject({ blocks: [] });
  });
});
