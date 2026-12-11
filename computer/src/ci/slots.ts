// Slot accounting for CI clones (work 168). A computer has N slot units (4 by
// default, one per 2 vCPU / 8 GiB); a job takes its size's units, and its
// clone one index: the index names its network namespace, its veth's subnet
// (10.200.<index>.0/30) and its directory, so it is the lowest index free.
//
// Invariants:
// - Units taken never exceed N, and every live job holds exactly its size's
//   units and one index below N (a clone of any size is one VM).
// - One live job per jobId.
// - Pure: no I/O. The service holds the only instance.

import { CI_SIZES, type CiSize } from '../ci-protocol.js';

export interface Lease {
  jobId: string;
  size: CiSize;
  index: number;
  units: number;
}

export type Refusal = 'full' | 'duplicate' | 'unsupported-size';

export class Slots {
  private readonly leases = new Map<string, Lease>();

  constructor(readonly total: number) {
    if (!Number.isInteger(total) || total < 1) throw new Error(`slot count must be a positive integer, not ${total}`);
  }

  get used(): number {
    let n = 0;
    for (const l of this.leases.values()) n += l.units;
    return n;
  }

  get free(): number {
    return this.total - this.used;
  }

  /** Whether a job of `size` fits on an empty computer of this many slots. */
  fitsAtAll(size: CiSize): boolean {
    return CI_SIZES[size].slots <= this.total;
  }

  /** Take the units and an index for `jobId`, or say why not. */
  take(jobId: string, size: CiSize): Lease | Refusal {
    if (this.leases.has(jobId)) return 'duplicate';
    const units = CI_SIZES[size].slots;
    if (units > this.total) return 'unsupported-size';
    if (units > this.free) return 'full';
    const taken = new Set([...this.leases.values()].map((l) => l.index));
    let index = 0;
    while (taken.has(index)) index++;
    const lease = { jobId, size, index, units };
    this.leases.set(jobId, lease);
    return lease;
  }

  release(jobId: string): boolean {
    return this.leases.delete(jobId);
  }

  get(jobId: string): Lease | undefined {
    return this.leases.get(jobId);
  }

  /** The indexes of live clones (the reaper leaves these alone). */
  indexes(): Set<number> {
    return new Set([...this.leases.values()].map((l) => l.index));
  }

  all(): Lease[] {
    return [...this.leases.values()];
  }
}
