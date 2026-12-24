// How much memory ci.slice has left (work 168), for burst admission: a job
// beyond the guaranteed slots starts only while the slice has room for it.
//
//   free = MemoryMax - (memory.current - reclaimable)
//   reclaimable = file - shmem   (page cache the kernel can drop or write back;
//                                 tmpfs pages, the staged golden among them,
//                                 cannot go anywhere: there is no swap)
//
// Invariants:
// - Unknown is never room: a slice without a MemoryMax, an unreadable file or
//   a malformed one reads as undefined, and service.ts then admits no burst job.
// - Pure but for the reads (sysfs; synchronous, a few small files).

import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface SliceMemory {
  maxMiB: number;
  currentMiB: number;
  anonMiB: number;
  fileMiB: number;
  shmemMiB: number;
  /** MemoryMax less what cannot be reclaimed. */
  freeMiB: number;
}

const MiB = 1024 * 1024;

/** memory.max, memory.current and memory.stat (its text) to a SliceMemory; undefined when unbounded or malformed. */
export function parseSliceMemory(max: string, current: string, stat: string): SliceMemory | undefined {
  const m = max.trim();
  const c = current.trim();
  if (!/^\d+$/.test(m) || !/^\d+$/.test(c)) return undefined;
  const field = (k: string) => {
    const v = stat.match(new RegExp(`^${k} (\\d+)$`, 'm'))?.[1];
    return v === undefined ? undefined : Number(v);
  };
  const anon = field('anon');
  const file = field('file');
  const shmem = field('shmem');
  if (anon === undefined || file === undefined || shmem === undefined) return undefined;
  const maxB = Number(m);
  const curB = Number(c);
  const reclaimable = Math.max(0, file - shmem);
  const free = maxB - Math.max(0, curB - reclaimable);
  return {
    maxMiB: Math.floor(maxB / MiB),
    currentMiB: Math.round(curB / MiB),
    anonMiB: Math.round(anon / MiB),
    fileMiB: Math.round(file / MiB),
    shmemMiB: Math.round(shmem / MiB),
    freeMiB: Math.floor(free / MiB),
  };
}

/** The slice's memory now (`dir`: its cgroup, e.g. /sys/fs/cgroup/ci.slice); undefined when unknown. */
export function readSliceMemory(dir: string): SliceMemory | undefined {
  try {
    const r = (f: string) => readFileSync(path.join(dir, f), 'utf8');
    return parseSliceMemory(r('memory.max'), r('memory.current'), r('memory.stat'));
  } catch {
    return undefined;
  }
}
