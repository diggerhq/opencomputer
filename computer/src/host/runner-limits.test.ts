import { describe, expect, it } from 'vitest';
import { runnerMemoryLimits } from './runner-limits.js';

const GIB = 1024 ** 3;

describe('runnerMemoryLimits with a cap', () => {
  it('never lifts the 60% / 75% of RAM ceilings', () => {
    expect(runnerMemoryLimits(64 * GIB, 64 * GIB)).toEqual({ high: '39321M', max: '48G' });
    expect(runnerMemoryLimits(8 * GIB, 32 * GIB)).toEqual(runnerMemoryLimits(8 * GIB));
  });
});
