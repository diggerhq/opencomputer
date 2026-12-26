import { describe, expect, it } from 'vitest';
import type { JournalEvent } from '../protocol.js';
import { Ring } from './ring.js';

const ev = (seq: number): JournalEvent => ({ id: `ev_${seq}`, seq, createdAt: '', sessionId: 'cs_x', turnId: null, type: 't', actor: null, data: {} });

describe('Ring', () => {

  it('drops from the front by bytes, keeping the newest event', () => {
    const r = new Ring(30);
    for (let s = 1; s <= 5; s++) r.push(ev(s), 10);
    expect([r.first, r.last, r.bytes]).toEqual([3, 5, 30]);
    expect(r.since(1)).toBeUndefined();
    expect(r.since(2)?.map((e) => e.seq)).toEqual([3, 4, 5]);
    r.push(ev(6), 100);
    expect([r.first, r.last, r.count]).toEqual([6, 6, 1]);
  });

  it('compacts its arrays over many pushes', () => {
    const r = new Ring(100);
    for (let s = 1; s <= 50_000; s++) r.push(ev(s), 10);
    expect(r.count).toBe(10);
    expect(r.since(49_995)?.map((e) => e.seq)).toEqual([49_996, 49_997, 49_998, 49_999, 50_000]);
    expect(r.bytesAfter(49_995)).toBe(50);
  });
});
