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
    l.delta(S, text('>'), 4); // the first goes at once
    l.delta(S, text('A'), 4);
    l.delta(S, text('B'), 6);
    vi.advanceTimersByTime(MERGE_MS);
    expect(sent).toMatchObject([{ deltas: [{ data: { text: '>' }, offset: 0 }] }, { epoch: 1, deltas: [{ data: { text: 'AB' }, offset: 1, afterSeq: 6 }] }]);

    l.delta(S, text('C'), 6); // waits for its frame when the writer is replaced
    l.reset(S);
    l.attach(S, { epoch: 2, lastSeq: 7 });
    l.block(S, 'b1');
    vi.advanceTimersByTime(MERGE_MS);
    expect(sent).toHaveLength(2);

    l.delta(S, text('>ABC'), 7); // the new writer's catch-up
    l.block(S, 'b1');
    expect(sent.at(-1)).toMatchObject({ epoch: 2, deltas: [{ data: { text: '>ABC' }, whole: true, afterSeq: 7 }] });
  });

  it('sends a delta at once after a quiet window, and no two frames closer than the window', () => {
    const t0 = Date.now();
    const sent: { at: number; offset: number; text: unknown }[] = [];
    const l = deltaLink({ send: (m) => (sent.push({ at: Date.now() - t0, offset: m.deltas[0]!.offset, text: (m.deltas[0]!.data as { text: string }).text }), true), buffered: () => 0, holdBytes: 1 });
    l.watch(S, Infinity);
    l.attach(S, { epoch: 1, lastSeq: 0 });
    for (const [ms, t] of [[0, 'a'], [10, 'b'], [25, 'c'], [39, 'd'], [41, 'e'], [130, 'f'], [135, 'g'], [300, 'h']] as const) {
      vi.advanceTimersByTime(t0 + ms - Date.now());
      l.delta(S, text(t), 0);
    }
    vi.advanceTimersByTime(MERGE_MS);
    expect(sent).toEqual([
      { at: 0, offset: 0, text: 'a' },
      { at: 40, offset: 1, text: 'bcd' },
      { at: 80, offset: 4, text: 'e' },
      { at: 130, offset: 5, text: 'f' },
      { at: 170, offset: 6, text: 'g' },
      { at: 300, offset: 7, text: 'h' },
    ]);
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
});
