// Slot accounting for CI clones (work 168). A computer has G guaranteed slot
// units (4 by default, one per 2 vCPU / 8 GiB) and bursts to B units in all
// (8 by default); a job takes its size's units, and its clone one index: the
// index names its network namespace, its veth's subnet (10.200.<index>.0/30)
// and its directory, so it is the lowest index free.
//
// Admission (Mohamed, 2026-12-11: "4 jobs guaranteed, up to 8 when they fit"):
// - within the guaranteed units, a job always starts;
// - beyond them, up to B, only when `mayBurst` says the slice has the memory
//   (service.ts: ci.slice free memory at least the threshold). Its lease is
//   marked `burst`. CPU is oversubscribed inside the CI cpuset; memory is the
//   thing the check protects.
//
// Invariants:
// - Units taken never exceed B, and every live job holds exactly its size's
//   units and one index below B (a clone of any size is one VM).
// - Units taken beyond G were each admitted by `mayBurst` at the time.
// - One live job per jobId.
// - Pure: no I/O. The service holds the only instance.

import { CI_SIZES, type CiSize } from '../ci-protocol.js';

export interface Lease {
  jobId: string;
  size: CiSize;
  index: number;
  units: number;
  /** Admitted beyond the guaranteed units, on free memory. */
  burst: boolean;
}

export type Refusal = 'full' | 'no-memory' | 'duplicate' | 'unsupported-size';

export class Slots {
  private readonly leases = new Map<string, Lease>();
  /** All units, guaranteed and burst. */
  readonly total: number;

  constructor(
    readonly guaranteed: number,
    burstTotal = guaranteed,
  ) {
    if (!Number.isInteger(guaranteed) || guaranteed < 1) throw new Error(`slot count must be a positive integer, not ${guaranteed}`);
    if (!Number.isInteger(burstTotal)) throw new Error(`burst slot count must be an integer, not ${burstTotal}`);
    this.total = Math.max(guaranteed, burstTotal);
  }

  get used(): number {
    let n = 0;
    for (const l of this.leases.values()) n += l.units;
    return n;
  }

  /** Units a job gets with no condition. */
  get free(): number {
    return Math.max(0, this.guaranteed - this.used);
  }

  /** Units in use beyond the guaranteed ones. */
  get burstUsed(): number {
    return Math.max(0, this.used - this.guaranteed);
  }

  /** Units beyond the free guaranteed ones, up to the burst total (each still needs the memory). */
  get burstHeadroom(): number {
    return this.total - this.used - this.free;
  }

  /** Whether a job of `size` fits in the guaranteed units of an empty computer. */
  fitsAtAll(size: CiSize): boolean {
    return CI_SIZES[size].slots <= this.guaranteed;
  }

  /** Take the units and an index for `jobId`, or say why not. `mayBurst` is asked only when the job needs burst units. */
  take(jobId: string, size: CiSize, mayBurst: () => boolean = () => false): Lease | Refusal {
    if (this.leases.has(jobId)) return 'duplicate';
    const units = CI_SIZES[size].slots;
    if (units > this.guaranteed) return 'unsupported-size';
    const after = this.used + units;
    if (after > this.total) return 'full';
    const burst = after > this.guaranteed;
    if (burst && !mayBurst()) return 'no-memory';
    const taken = new Set([...this.leases.values()].map((l) => l.index));
    let index = 0;
    while (taken.has(index)) index++;
    const lease = { jobId, size, index, units, burst };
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
