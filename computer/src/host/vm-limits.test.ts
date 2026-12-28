// The machine-wide limits live in a shell script (deploy/vm/limits.sh, run at
// provision time and on every boot); this runs its pure part with fake
// machines and checks it against the per-runner limits in runner-limits.ts.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runnerMemoryLimits } from './runner-limits.js';

const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/vm/limits.sh');

function print(memTotalKib: number, nproc: number, ci?: { siblings: string[] }): Record<string, string> {
  const out = execFileSync('bash', [SCRIPT, '--print'], {
    env: {
      ...process.env,
      SP_LIMITS_MEMTOTAL_KIB: String(memTotalKib),
      SP_LIMITS_NPROC: String(nproc),
      SP_LIMITS_CI: ci ? '1' : '0',
      SP_LIMITS_SIBLINGS: ci?.siblings.join(' ') ?? '',
    },
    encoding: 'utf8',
  });
  return Object.fromEntries(out.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

function limits(memTotalKib: number, nproc: number, ci?: { siblings: string[] }): Record<string, number> {
  const p = print(memTotalKib, nproc, ci);
  return Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'CI_CPUS').map(([k, v]) => [k, Number(v)]));
}

const mib = (s: string) => Number.parseInt(s, 10) * (s.endsWith('G') ? 1024 : 1);

describe('deploy/vm/limits.sh', () => {
  it('nests: runners inside the user slice, one runner inside the runners slice, high below max', () => {
    for (const [kib, n] of [[2_000_000, 1], [8_090_000, 2], [16_300_000, 4], [32_800_000, 8], [65_842_600, 16], [263_000_000, 64]]) {
      const l = limits(kib, n);
      expect(l.USER_HIGH_MIB).toBeLessThan(l.USER_MAX_MIB);
      expect(l.RUNNERS_MAX_MIB).toBeLessThanOrEqual(l.USER_HIGH_MIB);
      expect(l.RUNNERS_HIGH_MIB).toBeLessThan(l.RUNNERS_MAX_MIB);
      expect(l.RUNNERS_CPU).toBeLessThanOrEqual(l.USER_CPU);
      expect(l.USER_MAX_MIB + 1024).toBeLessThanOrEqual(l.MEM_TOTAL_MIB);
      if (kib >= 8_000_000) expect(mib(runnerMemoryLimits(kib * 1024).max)).toBeLessThanOrEqual(l.RUNNERS_MAX_MIB);
    }
  });
});
