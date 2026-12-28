import { describe, expect, it, vi } from 'vitest';
import {
  ASKED_MS,
  type Candidate,
  MIN_IDLE_MS,
  memoryRelief,
  parseCgroupMemory,
  plan,
  runnersSlice,
  sliceFigures,
  unitDirs,
} from './memory-pressure.js';

const GiB = 2 ** 30;
const MiB = 2 ** 20;
// Runners MemoryHigh per limits.sh: 64 GiB / 16 vCPU with CI on, and the small 8 GiB / 2 vCPU host.
const BIG = 21_700 * MiB;
const SMALL = 5_940 * MiB;
const min = 60_000;
const c = (id: string, idleMin: number, usedGiB?: number, previewing = false): Candidate => ({
  id,
  idleMs: idleMin * min,
  previewing,
  ...(usedGiB !== undefined && { used: usedGiB * GiB }),
});
const ids = (p: { stop: Candidate[] }) => p.stop.map((x) => x.id);

describe('runnersSlice', () => {
  it('is nested by the dashes of its name, as systemd makes it (sandbox-gates.sh)', () => {
    expect(runnersSlice(1001)).toBe(
      '/sys/fs/cgroup/user.slice/user-1001.slice/user@1001.service/slack.slice/slack-presence.slice/slack-presence-runners.slice',
    );
  });
});

describe('parseCgroupMemory', () => {
  it('leaves out reclaimable page cache but not tmpfs', () => {
    const stat = 'anon 100\nfile 300\nshmem 120\nfile_mapped 5\n';
    expect(parseCgroupMemory('1000\n', '2000\n', stat)).toEqual({ used: 1000 - (300 - 120), high: 2000 });
  });
  it('has no high when unbounded, and refuses garbage', () => {
    expect(parseCgroupMemory('10', 'max\n', '')).toEqual({ used: 10 });
    expect(parseCgroupMemory('10', undefined, '')).toEqual({ used: 10 });
    expect(parseCgroupMemory('', '5', '')).toBeUndefined();
  });
});

describe('plan', () => {
  it('does nothing below the trigger', () => {
    expect(plan({ used: 0.84 * BIG, high: BIG }, [c('a', 60, 4)])).toEqual({ stop: [] });
    expect(plan({ used: 30 * GiB }, [c('a', 60, 4)])).toEqual({ stop: [] });
    expect(plan(undefined, [c('a', 60, 4)])).toEqual({ stop: [] });
  });

  it('stops the longest idle until the target is reached, no more', () => {
    // 0.9 * 21.2G used: needs ~3.2 GB down to 75%.
    const p = plan({ used: 0.9 * BIG, high: BIG }, [c('a', 20, 2), c('b', 90, 2), c('c', 40, 2), c('d', 30, 2)]);
    expect(ids(p)).toEqual(['b', 'c']);
  });

  it('never stops one idle less than the floor', () => {
    const p = plan({ used: 0.97 * BIG, high: BIG }, [c('fresh', MIN_IDLE_MS / min - 1, 8)]);
    expect(p.stop).toEqual([]);
    expect(p.unrelieved).toBeCloseTo((0.97 - 0.75) * BIG);
  });

  it('keeps preview holders until the last resort, then stops them last', () => {
    const idle = [c('pv', 100, 3, true), c('plain', 15, 1)];
    expect(ids(plan({ used: 0.9 * BIG, high: BIG }, idle))).toEqual(['plain']);
    expect(ids(plan({ used: 0.96 * BIG, high: BIG }, idle))).toEqual(['plain', 'pv']);
  });

  it('counts runners already asked, so it does not stop more while they go', () => {
    const idle = [c('a', 60, 2), c('b', 50, 2)];
    expect(ids(plan({ used: 0.9 * BIG, high: BIG }, idle, 4 * GiB))).toEqual([]);
  });

  it('keeps runners with a background command like preview holders: last, and only past 95%', () => {
    const bg = { ...c('bg', 100, 3), background: true };
    expect(ids(plan({ used: 0.9 * BIG, high: BIG }, [bg, c('plain', 15, 1)]))).toEqual(['plain']);
    expect(ids(plan({ used: 0.96 * BIG, high: BIG }, [bg, c('plain', 15, 1)]))).toEqual(['plain', 'bg']);
  });

  it('says it is short at once when all it can ask do not cover the need', () => {
    const p = plan({ used: 0.9 * BIG, high: BIG }, [c('a', 60, 1)]);
    expect(ids(p)).toEqual(['a']);
    expect(p.unrelieved).toBeCloseTo((0.9 - 0.75) * BIG - GiB);
  });

  it('one per check when sizes are unknown', () => {
    expect(ids(plan({ used: 0.9 * BIG, high: BIG }, [c('a', 60), c('b', 50)]))).toEqual(['a']);
  });

  it('works at the small size (8 GB, 2 CPUs): one busy runner near its own cap, one idle one', () => {
    // A busy runner at 4 GB is not a candidate; the idle 1 GB one brings 5.1 GB (86%) below the trigger.
    const p = plan({ used: 5.1 * GiB, high: SMALL }, [c('idle', 30, 1)]);
    expect(ids(p)).toEqual(['idle']);
    // Nothing idle: said, not acted on.
    expect(plan({ used: 5.1 * GiB, high: SMALL }, []).unrelieved).toBeGreaterThan(0);
  });
});

describe('sliceFigures', () => {
  it('in MiB', () => {
    expect(sliceFigures({ used: 3 * GiB, high: BIG })).toEqual({ runners_mem_mb: 3072, runners_high_mb: 21_700 });
    expect(sliceFigures(undefined)).toEqual({});
  });
});

describe('unitDirs', () => {
  it('finds services and scopes under nested slices', () => {
    const d = (name: string, dir = true) => ({ name, isDirectory: () => dir });
    const tree: Record<string, ReturnType<typeof d>[]> = {
      '/s': [d('sp-runner-a.service'), d('p-x.slice'), d('memory.current', false)],
      '/s/p-x.slice': [d('sp-runner-b.service'), d('libpod-1.scope')],
    };
    const m = unitDirs('/s', ((dir: string) => tree[dir] ?? []) as never);
    expect(Object.fromEntries(m)).toEqual({
      'sp-runner-a.service': '/s/sp-runner-a.service',
      'sp-runner-b.service': '/s/p-x.slice/sp-runner-b.service',
      'libpod-1.scope': '/s/p-x.slice/libpod-1.scope',
    });
  });
});

describe('memoryRelief', () => {
  /** A fake slice: `used` in GiB per unit; the slice holds their sum plus `other`. */
  function fake(high: number, units: Record<string, number>, other = 0) {
    const files = (used: number, h?: number) => ({
      'memory.current': String(Math.round(used * GiB)),
      'memory.stat': 'file 0\nshmem 0\n',
      ...(h !== undefined && { 'memory.high': String(h) }),
    });
    const read = (f: string) => {
      const dir = f.slice(0, f.lastIndexOf('/'));
      const name = f.slice(f.lastIndexOf('/') + 1) as 'memory.current';
      const all = Object.values(units).reduce((a, b) => a + b, other);
      const v = dir === '/s' ? files(all, high)[name] : files(units[dir.slice(3)] ?? 0)[name];
      if (v === undefined) throw new Error('ENOENT');
      return v;
    };
    const dirs = () => new Map(Object.keys(units).map((u) => [u, `/s/${u}`]));
    return { read, dirs };
  }

  it('asks the right runners once, counts them while they stop, and says when nothing is left', () => {
    const units: Record<string, number> = { 'u-a': 3, 'u-b': 2, 'u-busy': 12 };
    const { read, dirs } = fake(BIG, units);
    let now = 0;
    const stop = vi.fn();
    const unrelieved = vi.fn();
    let idle = [c('a', 60), c('b', 30)];
    const check = memoryRelief({
      slice: '/s',
      idle: () => idle,
      unit: (id) => `u-${id}`,
      stop,
      unrelieved,
      read,
      units: dirs,
      now: () => now,
      expected: () => true,
      blind: vi.fn(),
    });
    // 17 GB of 21.2G = 80%: below the trigger.
    check();
    expect(stop).not.toHaveBeenCalled();
    units['u-busy'] = 14.5; // 19.5 GB = 92%: needs ~3.6 GB
    check();
    expect(stop.mock.calls.map(([x]) => x.id)).toEqual(['a', 'b']);
    // Still stopping (exiting, so no longer idle-listed): counted as pending, not asked again.
    idle = [];
    check();
    expect(stop).toHaveBeenCalledTimes(2);
    // Gone, but the busy one grows: nothing idle left.
    delete units['u-a'];
    delete units['u-b'];
    idle = [];
    units['u-busy'] = 19.5;
    check();
    check();
    expect(unrelieved).toHaveBeenCalledTimes(1);
    now += 60_000;
    check();
    expect(unrelieved).toHaveBeenCalledTimes(2);
  });

  it('does nothing when the slice cannot be read', () => {
    const stop = vi.fn();
    memoryRelief({
      slice: '/nope',
      idle: () => [c('a', 60)],
      unit: () => undefined,
      stop,
      unrelieved: stop,
      read: () => {
        throw new Error('ENOENT');
      },
      expected: () => true,
      blind: stop,
    })();
    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith('unreadable');
  });

  it('says once that it cannot see the slice, only when it should (a podman host with runners)', () => {
    const blind = vi.fn();
    let expected = false;
    const check = memoryRelief({
      slice: '/s', idle: () => [], unit: () => undefined, stop: vi.fn(), unrelieved: vi.fn(), expected: () => expected, blind,
      read: (f) => (f.endsWith('memory.high') ? 'max\n' : f.endsWith('memory.stat') ? '' : '100'),
    });
    check();
    expect(blind).not.toHaveBeenCalled();
    expected = true;
    check();
    check();
    expect(blind.mock.calls).toEqual([['unbounded']]);
  });

  it('stops counting a runner asked to exit after ASKED_MS, or once it is idle again (a message kept it)', () => {
    const units: Record<string, number> = { 'u-a': 5, 'u-b': 4, 'u-busy': 11 };
    const { read, dirs } = fake(BIG, units);
    let now = 0;
    const stop = vi.fn();
    let idle = [c('a', 60), c('b', 30)];
    const check = memoryRelief({
      slice: '/s', idle: () => idle, unit: (id) => `u-${id}`, stop, unrelieved: vi.fn(), read, units: dirs, now: () => now,
      expected: () => true, blind: vi.fn(),
    });
    // 20 GB of 21.2G: 'a' (5 GB) alone covers the ~4.1 GB down to 75%.
    check();
    expect(stop.mock.calls.map(([x]) => x.id)).toEqual(['a']);
    // 'a' stays up with work left (no longer idle-listed, unit still there): counted until ASKED_MS.
    idle = [c('b', 30)];
    check();
    expect(stop).toHaveBeenCalledTimes(1);
    now += ASKED_MS;
    check();
    expect(stop.mock.calls.map(([x]) => x.id)).toEqual(['a', 'b']);
    // 'b' is idle again at once (a message reset its exit): no longer counted, and asked again when due.
    stop.mockClear();
    idle = [c('b', 30)];
    check();
    expect(stop.mock.calls.map(([x]) => x.id)).toEqual(['b']);
  });
});
