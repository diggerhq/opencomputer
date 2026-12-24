import { describe, expect, it } from 'vitest';
import { Slots } from './slots.js';

describe('Slots', () => {
  it('takes units by size and the lowest free index', () => {
    const s = new Slots(4);
    expect(s.take('a', '2x8')).toMatchObject({ index: 0, units: 1 });
    expect(s.take('b', '4x16')).toMatchObject({ index: 1, units: 2 });
    expect(s.free).toBe(1);
    expect(s.take('c', '4x16')).toBe('full');
    expect(s.take('d', '2x8')).toMatchObject({ index: 2 });
    expect(s.free).toBe(0);
    s.release('a');
    expect(s.take('e', '2x8')).toMatchObject({ index: 0 });
    expect(s.indexes()).toEqual(new Set([0, 1, 2]));
  });

  it('refuses a live jobId and a size larger than the computer', () => {
    const s = new Slots(2);
    expect(s.take('a', '2x8')).toMatchObject({ index: 0 });
    expect(s.take('a', '2x8')).toBe('duplicate');
    expect(s.take('b', '8x32')).toBe('unsupported-size');
    expect(s.fitsAtAll('8x32')).toBe(false);
    expect(s.fitsAtAll('4x16')).toBe(true);
  });

  it('an 8x32 job takes the whole default computer', () => {
    const s = new Slots(4);
    expect(s.take('big', '8x32')).toMatchObject({ index: 0, units: 4 });
    expect(s.take('small', '2x8')).toBe('full');
    expect(s.release('big')).toBe(true);
    expect(s.release('big')).toBe(false);
    expect(s.free).toBe(4);
  });

  it('never hands out more units than it has', () => {
    const s = new Slots(4);
    const sizes = ['2x8', '4x16', '8x32'] as const;
    let n = 0;
    for (let i = 0; i < 500; i++) {
      const r = s.take(`j${i}`, sizes[i % 3]);
      if (typeof r === 'object') n++;
      if (i % 4 === 3) for (const l of s.all().slice(0, 1)) s.release(l.jobId);
      expect(s.used).toBeLessThanOrEqual(4);
      expect(new Set(s.all().map((l) => l.index)).size).toBe(s.all().length);
    }
    expect(n).toBeGreaterThan(0);
  });

  it('rejects a bad slot count', () => {
    expect(() => new Slots(0)).toThrow();
    expect(() => new Slots(1.5)).toThrow();
  });
});

describe('Slots, burst', () => {
  it('admits beyond the guaranteed units only when mayBurst says so, up to the burst total', () => {
    const s = new Slots(4, 8);
    for (const j of ['a', 'b', 'c', 'd']) expect(s.take(j, '2x8', () => false)).toMatchObject({ burst: false });
    expect(s.free).toBe(0);
    expect(s.burstHeadroom).toBe(4);
    expect(s.take('e', '2x8', () => false)).toBe('no-memory');
    expect(s.take('e', '2x8', () => true)).toMatchObject({ index: 4, burst: true });
    expect(s.burstUsed).toBe(1);
    expect(s.take('f', '4x16', () => true)).toMatchObject({ index: 5, burst: true, units: 2 });
    expect(s.take('g', '4x16', () => true)).toBe('full');
    expect(s.take('g', '2x8', () => true)).toMatchObject({ index: 6 });
    expect(s.used).toBe(8);
    expect(s.take('h', '2x8', () => true)).toBe('full');
    s.release('a');
    expect(s.free).toBe(0);
    expect(s.take('h', '2x8', () => false)).toBe('no-memory');
  });

  it('asks mayBurst only for a job that needs burst units; a job straddling the line is burst', () => {
    const s = new Slots(4, 8);
    let asked = 0;
    const may = () => (asked++, true);
    s.take('a', '4x16', may);
    s.take('b', '2x8', may);
    expect(asked).toBe(0);
    expect(s.take('c', '4x16', may)).toMatchObject({ burst: true });
    expect(asked).toBe(1);
  });

  it('a burst total under the guaranteed means no burst', () => {
    const s = new Slots(4, 2);
    expect(s.total).toBe(4);
    for (const j of ['a', 'b', 'c', 'd']) s.take(j, '2x8');
    expect(s.take('e', '2x8', () => true)).toBe('full');
  });

  it('never exceeds the burst total, and every unit beyond the guaranteed was allowed', () => {
    const s = new Slots(4, 8);
    const sizes = ['2x8', '4x16', '8x32'] as const;
    for (let i = 0; i < 500; i++) {
      const allow = i % 3 !== 0;
      const before = s.used;
      const r = s.take(`j${i}`, sizes[i % 3], () => allow);
      if (typeof r === 'object' && before + r.units > 4) expect(allow && r.burst).toBe(true);
      if (i % 3 === 2) for (const l of s.all().slice(0, 1)) s.release(l.jobId);
      expect(s.used).toBeLessThanOrEqual(8);
      expect(new Set(s.all().map((l) => l.index)).size).toBe(s.all().length);
      expect(Math.max(...s.all().map((l) => l.index), -1)).toBeLessThan(8);
    }
  });
});
