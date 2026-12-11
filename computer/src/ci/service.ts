// The oc-ci service's state (work 168): the slots, the live clones, the golden
// image they restore from, and whether it takes jobs.
//
// Ready means: a golden resolved and staged in RAM, and not draining. Not
// ready, `assign` is refused with `unavailable` and `status` says why; the
// service keeps running, so `status` answers and a golden built later is
// picked up by `reload` (main.ts calls it every minute while not ready).
// Switching to another golden while ready takes a restart (drain first):
// staging removes the old golden from RAM.
//
// Invariants:
// - A job holds its slot units from `assign` until its clone's teardown ends
//   (the reaper leaves a leased index alone).
// - Draining is one way: no new job is taken, and with `cancel` the running
//   ones are stopped too. The service's stop (SIGTERM) is a drain with cancel.

import { CI_SIZES, type CiErrorCode, type CiSize, type CiStatus, type CloneView } from '../ci-protocol.js';
import { Clone, type CloneDeps } from './clone.js';
import { type Golden, howServed, resolveGolden, servedSizes, stage } from './golden.js';
import { errMsg } from './log.js';
import { Slots } from './slots.js';

export class Refused extends Error {
  constructor(
    readonly code: CiErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface ServiceDeps extends CloneDeps {
  /** Resolve and stage a golden (golden.ts; a fake in tests). */
  loadGolden?: () => Promise<Golden>;
}

const RECENT = 20;

export class CiService {
  readonly slots: Slots;
  private readonly clones = new Map<string, { clone: Clone; done: Promise<CloneView> }>();
  private readonly recent: CloneView[] = [];
  private golden?: Golden;
  private notReady?: string = 'starting';
  draining = false;

  constructor(private readonly d: ServiceDeps) {
    this.slots = new Slots(d.config.slots);
  }

  get ready() {
    return !this.notReady && !this.draining;
  }

  /** Resolve and stage the golden image; not ready (with the reason) when that fails. */
  async reload(): Promise<boolean> {
    try {
      const load = this.d.loadGolden ?? (() => defaultLoad(this.d));
      const g = await load();
      if (servedSizes(g.meta).length === 0) throw new Error(`golden ${g.name} (${g.meta.cpus} vCPU, ${g.meta.memoryMiB} MiB) serves none of ${Object.keys(CI_SIZES).join(', ')}`);
      if (this.golden?.name !== g.name) this.d.log('info', 'golden.ready', { golden: g.name, sizes: servedSizes(g.meta) });
      this.golden = g;
      this.notReady = undefined;
      return true;
    } catch (e) {
      const reason = `no golden image: ${errMsg(e)}`;
      if (reason !== this.notReady) this.d.log('warn', 'golden.unavailable', { reason });
      this.notReady = reason;
      return false;
    }
  }

  /** Take a job: a slot lease and a clone, started now. Throws `Refused`. */
  assign(jobId: string, size: CiSize, jitConfig: string): { index: number } {
    if (this.draining) throw new Refused('draining', 'this computer is draining; it takes no new CI jobs');
    const g = this.golden;
    if (this.notReady || !g) throw new Refused('unavailable', this.notReady ?? 'no golden image');
    const how = howServed(g.meta, size);
    if (!how) throw new Refused('unsupported-size', `golden ${g.name} does not serve ${size} (it serves ${servedSizes(g.meta).join(', ')})`);
    const lease = this.slots.take(jobId, size);
    if (lease === 'duplicate') throw new Refused('duplicate', `job ${jobId} is already running here`);
    if (lease === 'unsupported-size') throw new Refused('unsupported-size', `${size} needs ${CI_SIZES[size].slots} slots; this computer has ${this.slots.total}`);
    if (lease === 'full') throw new Refused('full', `${size} needs ${CI_SIZES[size].slots} slots; ${this.slots.free} of ${this.slots.total} free`);
    const clone = new Clone(this.d, lease, g, how === 'resize');
    this.d.log('info', 'clone.assigned', { jobId, size, index: lease.index, golden: g.name, freeSlots: this.slots.free });
    const done = clone.run(jitConfig).finally(() => {
      this.slots.release(jobId);
      this.clones.delete(jobId);
      this.recent.unshift({ ...clone.view });
      this.recent.length = Math.min(this.recent.length, RECENT);
    });
    this.clones.set(jobId, { clone, done });
    return { index: lease.index };
  }

  status(): CiStatus {
    const reason = this.notReady ?? (this.draining ? 'draining' : undefined);
    return {
      ready: !reason,
      reason,
      draining: this.draining,
      slots: this.slots.total,
      freeSlots: this.slots.free,
      sizes: this.golden && !this.notReady ? servedSizes(this.golden.meta).filter((s) => this.slots.fitsAtAll(s)) : [],
      golden: this.golden?.name,
      clones: [...this.clones.values()].map((c) => ({ ...c.clone.view })),
      recent: this.recent.map((v) => ({ ...v })),
    };
  }

  /** Stop taking jobs; with `cancel`, stop the running ones. Resolves whether every clone is gone within `timeoutMs`. */
  async drain(timeoutMs: number, cancel = false): Promise<boolean> {
    if (!this.draining) this.d.log('info', 'service.draining', { cancel, clones: this.clones.size });
    this.draining = true;
    if (cancel) for (const c of this.clones.values()) c.clone.cancel('draining');
    if (this.clones.size === 0) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((r) => (timer = setTimeout(() => r(false), timeoutMs)));
    const all = Promise.all([...this.clones.values()].map((c) => c.done)).then(() => true);
    const r = await Promise.race([all, timeout]);
    clearTimeout(timer);
    return r;
  }

  /** The indexes the reaper leaves alone. */
  live(): Set<number> {
    return this.slots.indexes();
  }
}

async function defaultLoad(d: CloneDeps): Promise<Golden> {
  const g = await resolveGolden(d.config.root, d.config.golden);
  const t0 = Date.now();
  if (await stage(g, d.config.shm)) d.log('info', 'golden.staged', { golden: g.name, ms: Date.now() - t0 });
  return g;
}
