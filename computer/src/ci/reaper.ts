// The oc-ci reaper (work 168): removes what clones leave behind that no live
// job owns: a VM unit (`oc-ci-vm-<k>.service`, its cloud-hypervisor inside),
// a network namespace (`oc-ci-<k>`, its veth with it) and a clone directory
// (`<root>/clones/<k>/`, the overlay and sockets).
//
// - At the service's start nothing is live, so everything goes: the helper's
//   `reap` (every unit and namespace of ours), every clone directory, and any
//   cloud-hypervisor of oc-ci outside a unit (none should exist; the helper
//   starts each in one).
// - Every minute after, `plan` picks what belongs to no lease. An index is
//   leased from the moment a job is assigned until its teardown ends, so a
//   clone being built or torn down is never reaped under it.

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import * as cmd from './commands.js';
import { type CiConfig, MAX_SLOTS } from './config.js';
import { type Exec, run } from './exec.js';
import { errMsg } from './log.js';

export interface Observed {
  units: number[];
  netns: number[];
  /** Entries of `<root>/clones/`. */
  dirs: string[];
}

export interface Plan {
  stop: number[];
  netDown: number[];
  rmDirs: string[];
}

/**
 * What to remove: everything observed whose index is a clone's (below
 * MAX_SLOTS) and not live. Index 63 is the golden build's (ci-golden/build.sh):
 * never ours to reap, or a build running beside the service loses its network. Pure.
 */
export function plan(o: Observed, live: Set<number>): Plan {
  const orphan = (k: number) => k < MAX_SLOTS && !live.has(k);
  const uniq = (xs: number[]) => [...new Set(xs)].sort((a, b) => a - b);
  return {
    stop: uniq(o.units.filter(orphan)),
    netDown: uniq(o.netns.filter(orphan)),
    // A name that is not an index is not a clone's; it goes too (nothing else lives there).
    rmDirs: o.dirs.filter((d) => !/^\d+$/.test(d) || orphan(Number(d)) || Number(d) >= MAX_SLOTS).sort(),
  };
}

export async function observe(c: CiConfig, x: Exec): Promise<Observed> {
  const [units, netns, dirs] = await Promise.all([
    x(cmd.listUnits).then((r) => cmd.parseUnits(r.stdout)),
    x(cmd.listNetns).then((r) => cmd.parseNetns(r.stdout)),
    readdir(path.join(c.root, 'clones')).catch(() => [] as string[]),
  ]);
  return { units, netns, dirs };
}

export interface Reaped {
  removed: string[];
  errors: string[];
}

/** One pass: remove what `plan` picks given the live indexes. */
export async function reap(c: CiConfig, x: Exec, live: () => Set<number>): Promise<Reaped> {
  const out: Reaped = { removed: [], errors: [] };
  const p = plan(await observe(c, x), live());
  const step = async (what: string, f: () => Promise<unknown>) => {
    // Re-checked per step: a job may have taken the index since the plan.
    try {
      await f();
      out.removed.push(what);
    } catch (e) {
      out.errors.push(`${what}: ${errMsg(e)}`);
    }
  };
  for (const k of p.stop) if (!live().has(k)) await step(`unit oc-ci-vm-${k}`, () => run(x, cmd.stopVm(c, k), 60_000));
  for (const k of p.netDown) if (!live().has(k)) await step(`netns oc-ci-${k}`, () => run(x, cmd.netDown(c, k)));
  for (const d of p.rmDirs) {
    if (/^\d+$/.test(d) && live().has(Number(d))) continue;
    await step(`clones/${d}`, () => rm(path.join(c.root, 'clones', d), { recursive: true, force: true }));
  }
  return out;
}

/** At start, nothing is live: remove every clone's unit, namespace and directory, and any stray VMM. */
export async function reapAll(c: CiConfig, x: Exec): Promise<Reaped> {
  const out: Reaped = { removed: [], errors: [] };
  try {
    await run(x, cmd.reapAll(c), 120_000);
    out.removed.push('helper reap');
  } catch (e) {
    out.errors.push(`helper reap: ${errMsg(e)}`);
  }
  // pkill exits 1 when nothing matched: the usual case.
  const k = await x(cmd.killStrayVmms);
  if (k.code === 0) out.removed.push('stray cloud-hypervisor');
  else if (k.code !== 1) out.errors.push(`pkill: exit ${k.code}: ${k.stderr.trim()}`);
  const rest = await reap(c, x, () => new Set());
  return { removed: [...out.removed, ...rest.removed], errors: [...out.errors, ...rest.errors] };
}
