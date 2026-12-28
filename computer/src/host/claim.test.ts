import { describe, expect, it } from 'vitest';
import { claimSpare } from './claim.js';

describe('claimSpare', () => {
  const steps = (o: { take?: () => string; claim?: () => Promise<void>; fork?: () => Promise<string> } = {}) => {
    const log: string[] = [];
    return {
      log,
      s: {
        take: o.take ?? (() => 'spare' as string),
        fork: o.fork ?? (async (r: string) => (log.push(`fork for ${r}`), '/fork')),
        claim: o.claim ?? (async () => void log.push('claim')),
        discard: (r: string) => void log.push(`discard ${r}`),
        release: (r: string) => void log.push(`release ${r}`),
      },
    };
  };

  it('a refused or unanswered claim discards the spare and keeps the fork for the cold start', async () => {
    const refused = steps({ claim: () => Promise.reject(new Error('claim refused: option x')) });
    expect(await claimSpare(refused.s)).toEqual({ missed: 'refused', forkPath: '/fork' });
    expect(refused.log).toEqual(['fork for spare', 'discard spare']);
    const slow = steps({ claim: () => Promise.reject(new Error('runner did not answer claim')) });
    expect(await claimSpare(slow.s)).toEqual({ missed: 'timeout', forkPath: '/fork' });
    const dead = steps({ claim: () => Promise.reject(new Error('runner gone')) });
    expect(await claimSpare(dead.s)).toEqual({ missed: 'gone', forkPath: '/fork' });
  });
});
