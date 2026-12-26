import { describe, expect, it } from 'vitest';
import type { SpareReport } from '../protocol.js';
import { Pool } from './pool.js';

type R = { spare?: SpareReport; name: string };
const spare = (name: string, s: Partial<SpareReport> = {}): R => ({ name, spare: { id: name, ready: true, version: 'v1', kind: 'fp', ...s } });

function pool(size = 2) {
  let t = 0;
  const launches: { resolve: () => void; reject: () => void }[] = [];
  const evicted: string[] = [];
  let failed = 0;
  const p = new Pool<R>({
    size,
    version: 'v1',
    launch: () => new Promise<void>((resolve, reject) => launches.push({ resolve, reject })),
    evict: (r, why) => evicted.push(`${r.name}:${why}`),
    failed: () => failed++,
    now: () => t,
    backoffMs: 1000,
    minLifeMs: 60_000,
  });
  return { p, launches, evicted, advance: (ms: number) => (t += ms), failed: () => failed };
}

describe('Pool', () => {
  it('gives a ready spare of this release of the session’s kind, once', () => {
    const { p } = pool();
    const a = spare('a', { ready: false });
    const b = spare('b', { kind: 'other' });
    const c = spare('c', { version: 'v0' });
    for (const r of [a, b, c]) p.add(r);
    expect(p.take('fp')).toBe('kind');
    expect(p.take(undefined)).toBe('kind');
    a.spare!.ready = true;
    expect(p.take('fp')).toBe(a);
    expect(p.take('fp')).toBe('kind');
    expect(pool().p.take('fp')).toBe('none');
  });
});
