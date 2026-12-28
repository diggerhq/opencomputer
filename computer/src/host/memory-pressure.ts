// Idle runners go early when the runners slice nears its memory limit (work 216).
//
// Runners and their containers live in slack-presence-runners.slice
// (deploy/vm/limits.sh). When what the slice cannot give back nears its
// MemoryHigh, the kernel throttles and reclaims inside it: everything in it
// stalls and its page cache is read back from disk. On 2026-12-27 that froze
// the whole host for minutes (memory went from 21.4 to 32.7 GB within one
// minute), and forks, launches and turns waited behind it. Idle runners (their
// containers, with the dev servers and builds left running) held most of that
// memory, for up to SP_IDLE_MS (2 h). So:
//
//   used    = memory.current - (file - shmem)   what the slice cannot drop:
//             page cache is reclaimable, tmpfs is not (there is no swap)
//   trigger = TRIGGER_SHARE of memory.high      act from here, before throttling
//   target  = TARGET_SHARE of memory.high       stop until used would be here;
//             the gap keeps it from flapping on every check
//
// Once used passes the trigger, idle runners are asked to exit (as the idle
// timer would later) until the memory of those asked covers used - target.
// Runners already asked count toward that while their containers stop, for at
// most ASKED_MS: one that a new message kept (no longer exiting) or that stays
// up with work left stops counting. Order: runners holding nothing first,
// then the longest idle. One that holds work a person may be waiting on (a
// served preview, or a background command whose end would wake its agent)
// goes only past LAST_RESORT_SHARE, where throttling is close and the
// alternative is a frozen host for everyone; those go last. Never one that is
// busy, already exiting, has a terminal open, or has been idle less than
// MIN_IDLE_MS. With nothing (more) to ask and used still past the trigger,
// the caller says so (`unrelieved`).
//
// Invariants:
// - Pure but for the reads (sysfs; synchronous, a few small files). Reading
//   never throws: unknown is never pressure, but it is said (`blind`), since
//   it means none of this runs.
// - A slice without a MemoryHigh ("max") is never under pressure.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const TRIGGER_SHARE = 0.85;
export const TARGET_SHARE = 0.75;
export const LAST_RESORT_SHARE = 0.95;
/**
 * A runner idle less than this stays. Of the next turns in a thread (7 days to 2026-12-28, all hosts), half start within
 * 90 s of the last one's end and 82% within 10 min; 15% come between 10 min and 2 h, the ones this rule may cost a cold
 * start (~10 s).
 */
export const MIN_IDLE_MS = 10 * 60_000;
/** How long a runner asked to exit counts as memory about to be freed. Containers stop within seconds. */
export const ASKED_MS = 60_000;
/** Memory can rise 11 GB in a minute: a check every few seconds leaves room to act between trigger and MemoryHigh. */
export const CHECK_MS = 5_000;

const MiB = 2 ** 20;

export interface CgroupMemory {
  /** Bytes the cgroup cannot give back: memory.current less reclaimable page cache. */
  used: number;
  /** memory.high in bytes; undefined when unbounded. */
  high?: number;
}

/** memory.current, memory.high and memory.stat to a CgroupMemory; undefined when malformed. */
export function parseCgroupMemory(current: string, high: string | undefined, stat: string): CgroupMemory | undefined {
  const c = current.trim();
  if (!/^\d+$/.test(c)) return undefined;
  const field = (k: string) => Number(stat.match(new RegExp(`^${k} (\\d+)$`, 'm'))?.[1] ?? 0);
  const used = Math.max(0, Number(c) - Math.max(0, field('file') - field('shmem')));
  const h = high?.trim();
  return { used, ...(h && /^\d+$/.test(h) && { high: Number(h) }) };
}

type Read = (f: string) => string;
const readFs: Read = (f) => readFileSync(f, 'utf8');

/** The memory of the cgroup at `dir`; undefined when it cannot be read. */
export function readCgroupMemory(dir: string, read: Read = readFs): CgroupMemory | undefined {
  try {
    let high: string | undefined;
    try {
      high = read(path.join(dir, 'memory.high'));
    } catch {}
    return parseCgroupMemory(read(path.join(dir, 'memory.current')), high, read(path.join(dir, 'memory.stat')));
  } catch {
    return undefined;
  }
}

/**
 * A slice's cgroup path below its manager: systemd nests a slice under one per dash-separated prefix of its name
 * (`a-b-c.slice` is `a.slice/a-b.slice/a-b-c.slice`).
 */
export function slicePath(name: string): string {
  const parts = name.replace(/\.slice$/, '').split('-');
  return parts.map((_, i) => `${parts.slice(0, i + 1).join('-')}.slice`).join('/');
}

/** The runners slice (runner-limits.ts `--slice=`) in the user manager of `uid` (cgroup v2, systemd). */
export const runnersSlice = (uid: number) =>
  `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/${slicePath('slack-presence-runners.slice')}`;

/** Why the slice's memory is not known, when it is not: 'unreadable' (no such cgroup, or malformed), 'unbounded' (no MemoryHigh). */
export const blindness = (m: CgroupMemory | undefined) => (!m ? 'unreadable' : m.high === undefined ? 'unbounded' : undefined);

/** Each unit's cgroup directory under `slice` (per-person slices nest under it), by unit name; empty when unreadable. */
export function unitDirs(slice: string, list = (d: string) => readdirSync(d, { withFileTypes: true })): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, depth: number) => {
    let entries: ReturnType<typeof list>;
    try {
      entries = list(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (e.name.endsWith('.slice') && depth < 3) walk(p, depth + 1);
      else if (e.name.endsWith('.service') || e.name.endsWith('.scope')) out.set(e.name, p);
    }
  };
  walk(slice, 0);
  return out;
}

export interface Candidate {
  id: string;
  idleMs: number;
  /** Serves a preview: a person may be looking at it. */
  previewing: boolean;
  /** A background command still runs: its end would wake the agent. */
  background?: boolean;
  /** Bytes it cannot give back; undefined when unknown. */
  used?: number;
}

export interface Plan<C extends Candidate> {
  /** Ask these to exit now. */
  stop: C[];
  /** Past the trigger with nothing (more) to ask: the bytes still to free. */
  unrelieved?: number;
}

/** Holds work a person may be waiting on. */
const holds = (c: Candidate) => c.previewing || !!c.background;

/**
 * Which idle runners to ask to exit now. `pending`: bytes held by runners already asked (they are stopping). A runner
 * of unknown memory counts as nothing, so with unknown sizes one goes per check.
 */
export function plan<C extends Candidate>(m: CgroupMemory | undefined, idle: C[], pending = 0): Plan<C> {
  if (!m?.high || m.used < TRIGGER_SHARE * m.high) return { stop: [] };
  let need = m.used - TARGET_SHARE * m.high - pending;
  if (need <= 0) return { stop: [] };
  const lastResort = m.used >= LAST_RESORT_SHARE * m.high;
  const order = idle
    .filter((c) => c.idleMs >= MIN_IDLE_MS && (lastResort || !holds(c)))
    .sort((a, b) => Number(holds(a)) - Number(holds(b)) || b.idleMs - a.idleMs);
  const stop: C[] = [];
  for (const c of order) {
    stop.push(c);
    need -= c.used ?? 0;
    if (need <= 0 || c.used === undefined) break;
  }
  // All asked and still short: said now, not after they are gone.
  return need > 0 && stop.length === order.length ? { stop, unrelieved: need } : { stop };
}

/** The slice's figures for host.sample and the events, in MiB. */
export const sliceFigures = (m: CgroupMemory | undefined): { runners_mem_mb?: number; runners_high_mb?: number } =>
  m ? { runners_mem_mb: Math.round(m.used / MiB), ...(m.high !== undefined && { runners_high_mb: Math.round(m.high / MiB) }) } : {};

export interface ReliefDeps<C extends Candidate> {
  /** The runners slice's cgroup directory. */
  slice: string;
  /** Idle runners that may be asked to exit (not busy, not exiting, no terminal open), `used` unset. */
  idle: () => C[];
  /** A runner's unit name, when it has a cgroup of its own (a container). */
  unit: (id: string) => string | undefined;
  /** Ask it to exit. */
  stop: (c: C, m: CgroupMemory) => void;
  /** Past the trigger with nothing (more) to ask (at most once a minute). */
  unrelieved: (bytes: number, m: CgroupMemory) => void;
  /** Whether the slice should be readable now (a podman host with runners): it may be missing before the first. */
  expected: () => boolean;
  /** The slice's memory cannot be known while expected (once per kind): nothing is relieved. */
  blind: (why: 'unreadable' | 'unbounded') => void;
  read?: Read;
  units?: (slice: string) => Map<string, string>;
  now?: () => number;
}

/** One check of the runners slice (call every CHECK_MS): asks idle runners to exit per `plan`. */
export function memoryRelief<C extends Candidate>(d: ReliefDeps<C>) {
  const read = d.read ?? readFs;
  const units = d.units ?? unitDirs;
  const now = d.now ?? Date.now;
  /** Runners asked, by when: until their unit is gone, they are idle again (a message kept them), or ASKED_MS. */
  const asked = new Map<string, number>();
  const said = new Set<string>();
  let saidAt = -Infinity;
  return () => {
    const m = readCgroupMemory(d.slice, read);
    const why = blindness(m);
    if (why && d.expected() && !said.has(why)) said.add(why), d.blind(why);
    if (!m?.high || m.used < TRIGGER_SHARE * m.high) return;
    const dirs = units(d.slice);
    const usedOf = (id: string) => {
      const u = d.unit(id);
      const dir = u && dirs.get(u);
      return dir ? readCgroupMemory(dir, read)?.used : undefined;
    };
    const candidates = d.idle();
    const idleNow = new Set(candidates.map((c) => c.id));
    let pending = 0;
    for (const [id, at] of asked) {
      const u = d.unit(id);
      if (!u || !dirs.has(u) || idleNow.has(id) || now() - at >= ASKED_MS) asked.delete(id);
      else pending += usedOf(id) ?? 0;
    }
    const idle = candidates.filter((c) => !asked.has(c.id)).map((c) => ({ ...c, used: usedOf(c.id) }));
    const p = plan(m, idle, pending);
    for (const c of p.stop) {
      if (d.unit(c.id)) asked.set(c.id, now());
      d.stop(c, m);
    }
    if (p.unrelieved !== undefined && now() - saidAt >= 60_000) {
      saidAt = now();
      d.unrelieved(p.unrelieved, m);
    }
  };
}
