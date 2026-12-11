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

/** SMT pairs as Azure numbers them: CPU i and i+1 share a core. */
const pairs = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? `${i - 1}-${i}` : `${i}-${i + 1}`));
/** SMT pairs as many bare-metal hosts number them: CPU i and i+n/2. */
const split = (n: number) => Array.from({ length: n }, (_, i) => (i < n / 2 ? `${i},${i + n / 2}` : `${i - n / 2},${i}`));

const mib = (s: string) => Number.parseInt(s, 10) * (s.endsWith('G') ? 1024 : 1);

describe('deploy/vm/limits.sh', () => {
  it('stays close to the hand-tuned values on the 64 GiB / 16 vCPU host', () => {
    const l = limits(65_842_600, 16);
    expect(l).toMatchObject({ USER_CPU: 1500, RUNNERS_CPU: 1400, HOST_MAX_MIB: 2048 });
    // Was MemoryHigh=54G/MemoryMax=58G (user) and 50G/54G (runners).
    expect(l.USER_MAX_MIB / 1024).toBeCloseTo(56.5, 0);
    expect(l.RUNNERS_HIGH_MIB / 1024).toBeCloseTo(48.9, 0);
  });

  it('leaves the system a CPU and at least 1 GiB on an 8 GiB / 2 vCPU computer', () => {
    const l = limits(8_090_000, 2);
    expect(l).toMatchObject({ USER_CPU: 100, RUNNERS_CPU: 100, USER_MAX_MIB: 7900 - 1024 });
    expect(l.HOST_MAX_MIB).toBeGreaterThanOrEqual(768);
  });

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

  describe('CI carve-out (work 168)', () => {
    it('changes nothing without the marker', () => {
      const l = print(65_842_600, 16);
      expect(l).toMatchObject({ CI_THREADS: '0', CI_CPUS: '', CI_MEM_MIB: '0', USER_CPU: '1500' });
    });

    it('gives CI the highest 4 whole cores and half the RAM on 16 vCPU / 64 GiB', () => {
      const l = print(65_842_600, 16, { siblings: pairs(16) });
      expect(l).toMatchObject({ CI_THREADS: '8', CI_CPUS: '8-15', CI_MEM_MIB: '32768', USER_CPU: '700', RUNNERS_CPU: '600' });
      const n = limits(65_842_600, 16, { siblings: pairs(16) });
      expect(n.USER_MAX_MIB / 1024).toBeCloseTo(24.5, 0);
      expect(n.USER_MAX_MIB + n.CI_MEM_MIB + 1024).toBeLessThanOrEqual(n.MEM_TOTAL_MIB);
    });

    it('takes cores whole whatever the numbering', () => {
      expect(print(65_842_600, 16, { siblings: split(16) }).CI_CPUS).toBe('4-7,12-15');
      // No SMT: every CPU is its own core.
      const solo = Array.from({ length: 8 }, (_, i) => String(i));
      expect(print(32_800_000, 8, { siblings: solo }).CI_CPUS).toBe('4-7');
    });

    it('carves nothing out below 8 CPUs', () => {
      expect(print(16_300_000, 4, { siblings: pairs(4) })).toMatchObject({ CI_THREADS: '0', CI_MEM_MIB: '0', USER_CPU: '300' });
    });

    it('still nests with CI on', () => {
      for (const [kib, n] of [[32_800_000, 8], [65_842_600, 16], [263_000_000, 64]]) {
        const l = limits(kib, n, { siblings: pairs(n) });
        expect(l.CI_THREADS).toBe(n / 2);
        expect(l.RUNNERS_MAX_MIB).toBeLessThanOrEqual(l.USER_HIGH_MIB);
        expect(l.RUNNERS_CPU).toBeLessThanOrEqual(l.USER_CPU);
        expect(l.USER_CPU).toBeGreaterThanOrEqual(100);
      }
    });
  });
});
