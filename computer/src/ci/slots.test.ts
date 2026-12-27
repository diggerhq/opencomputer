import { describe, expect, it } from 'vitest';
import { Slots } from './slots.js';

describe('Slots, burst', () => {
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
