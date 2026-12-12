// The golden image a computer's clones restore from (work 168). Built by
// deploy/vm/ci-golden/build.sh into `<root>/golden/<name>/`: from the disk the
// release pins (ci-golden-pull.sh, `ghcr-<digest>`), or by hand:
//
//   golden.json   what it is: { name, cpus, memoryMiB, hotplug?, createdAt }
//   disk.qcow2    its frozen disk, the backing file of every clone's overlay
//   base.qcow2    when disk.qcow2 is a layer (a pulled golden): its backing file, by the
//                 relative name base.qcow2, a hard link of <root>/golden/.base/<digest>.qcow2
//                 that every golden on that base shares (qemu-img and Cloud Hypervisor
//                 resolve it beside disk.qcow2)
//   snapshot/     Cloud Hypervisor's snapshot (config.json, state.json, memory-ranges)
//
// `<root>/golden/current` is a symlink to the one in use. The snapshot is staged
// in RAM (`<shm>/<name>/`), because a restore from disk takes 17-33 s and from
// tmpfs 2.5 s (work 168 POC log); staging removes every other staged golden,
// so RAM holds one.
//
// Invariants:
// - A golden serves its own size, and larger sizes only when it was booted with
//   hotplug room for them (`hotplug.maxCpus` / `maxMemoryMiB`): the clone is
//   resized after the restore.
// - Staging copies to a temporary name and renames, so a half-copied snapshot
//   is never restored from.

import { cp, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { CI_SIZES, type CiSize } from '../ci-protocol.js';

export interface GoldenMeta {
  name: string;
  cpus: number;
  memoryMiB: number;
  hotplug?: { maxCpus: number; maxMemoryMiB: number };
  createdAt?: string;
}

export interface Golden {
  name: string;
  dir: string;
  disk: string;
  snapshot: string;
  meta: GoldenMeta;
}

const SNAPSHOT_FILES = ['config.json', 'state.json', 'memory-ranges'];

export function parseMeta(raw: unknown): GoldenMeta {
  const m = raw as Partial<GoldenMeta> | null;
  const posInt = (n: unknown) => Number.isInteger(n) && (n as number) > 0;
  if (!m || typeof m.name !== 'string' || !posInt(m.cpus) || !posInt(m.memoryMiB)) throw new Error('golden.json needs name, cpus and memoryMiB');
  if (m.hotplug !== undefined && (!posInt(m.hotplug?.maxCpus) || !posInt(m.hotplug?.maxMemoryMiB))) {
    throw new Error('golden.json hotplug needs maxCpus and maxMemoryMiB');
  }
  return { name: m.name, cpus: m.cpus!, memoryMiB: m.memoryMiB!, hotplug: m.hotplug, createdAt: m.createdAt };
}

/** The golden `name` (or `current`, followed) under `<root>/golden/`. Throws when it is missing or malformed. */
export async function resolveGolden(root: string, name: string): Promise<Golden> {
  const dir = await realpath(path.join(root, 'golden', name));
  const meta = parseMeta(JSON.parse(await readFile(path.join(dir, 'golden.json'), 'utf8')));
  const real = path.basename(dir);
  if (meta.name !== real) throw new Error(`golden.json names ${meta.name}, but its directory is ${real}`);
  const g = { name: real, dir, disk: path.join(dir, 'disk.qcow2'), snapshot: path.join(dir, 'snapshot'), meta };
  await stat(g.disk);
  for (const f of SNAPSHOT_FILES) await stat(path.join(g.snapshot, f));
  return g;
}

/** How a clone of `size` comes from this golden: as is, resized, or not at all. */
export function howServed(meta: GoldenMeta, size: CiSize): 'exact' | 'resize' | undefined {
  const s = CI_SIZES[size];
  if (s.cpus === meta.cpus && s.memoryMiB === meta.memoryMiB) return 'exact';
  const h = meta.hotplug;
  if (h && s.cpus >= meta.cpus && s.memoryMiB >= meta.memoryMiB && s.cpus <= h.maxCpus && s.memoryMiB <= h.maxMemoryMiB) return 'resize';
  return undefined;
}

export const servedSizes = (meta: GoldenMeta) => (Object.keys(CI_SIZES) as CiSize[]).filter((s) => howServed(meta, s));

async function sameSize(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([stat(a), stat(b)]);
    return x.size === y.size;
  } catch {
    return false;
  }
}

/** Put `g`'s snapshot in `<shm>/<name>/` unless it is there already; remove any other staged golden. Returns whether it copied. */
export async function stage(g: Golden, shm: string): Promise<boolean> {
  const dst = path.join(shm, g.name);
  for (const other of await readdir(shm).catch(() => [] as string[])) {
    if (other !== g.name) await rm(path.join(shm, other), { recursive: true, force: true });
  }
  let present = true;
  for (const f of SNAPSHOT_FILES) present &&= await sameSize(path.join(g.snapshot, f), path.join(dst, f));
  if (present) return false;
  const tmp = `${dst}.staging`;
  await rm(tmp, { recursive: true, force: true });
  await cp(g.snapshot, tmp, { recursive: true });
  await rm(dst, { recursive: true, force: true });
  await rename(tmp, dst);
  return true;
}
