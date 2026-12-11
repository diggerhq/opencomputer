// One CI job's clone, from restore to teardown (work 168):
//
//   restoring    overlay on the golden's disk, network namespace, VM restored
//                from the staged snapshot (helper `start`), resized when the
//                golden serves this size by hotplug, guest agent answering
//   prepping     fresh clock, hostname, machine-id and RNG seed (guest.ts)
//   running      `run.sh --jitconfig` as user runner; its output to the job log.
//                A reject clone sends the guest `reject` instead: the runner with
//                a job-started hook that prints the reason and exits 1, so the
//                job fails before its first step (work 168 PR 4)
//   tearing-down VM stopped, namespace removed, overlay deleted, log kept
//   done | failed
//
// Each step has its own timeout (config.ts); a cancel (drain, service stop)
// skips to teardown from wherever the clone is.
//
// Invariants:
// - Teardown always runs, every step of it even when one fails, and the clone's
//   directory is gone after it; whatever it leaves (a helper that failed) the
//   reaper removes once the slot is free.
// - The JIT config goes to the guest and nowhere else: not the log, not the
//   view, not an error message.
// - A clone runs one job: the runner is ephemeral (a JIT config is one job),
//   and the VM is destroyed after it, whatever its exit.

import { appendFile, mkdir, open, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CI_SIZES, type CloneState, type CloneView } from '../ci-protocol.js';
import * as cmd from './commands.js';
import type { CiConfig } from './config.js';
import { type Exec, run } from './exec.js';
import type { Golden } from './golden.js';
import { type GuestConn, freshIdentity, reachGuest } from './guest.js';
import type { Lease } from './slots.js';
import { type Logger, errMsg } from './log.js';

// A JIT runner never updates itself (verified 2026-12-11: 2.338.2 ran a job
// as is while 2.339.0 was current; 2.328.0 got this line and exited 0).
const DEPRECATED = /Runner version v?(\d+\.\d+\.\d+) is deprecated and cannot receive messages/;

export interface CloneDeps {
  config: CiConfig;
  exec: Exec;
  log: Logger;
  /** Reach the guest agent (guest.ts `reachGuest`; a fake in tests). */
  reach?: (vsock: string, port: number, timeoutMs: number) => Promise<GuestConn>;
  now?: () => number;
}

class Cancelled extends Error {}

/** The serial log's tail, appended to a failed job's log. */
const SERIAL_TAIL = 16 * 1024;

export class Clone {
  readonly view: CloneView;
  private conn?: GuestConn;
  private cancelled?: string;
  private readonly paths: cmd.ClonePaths;
  private readonly now: () => number;

  constructor(
    private readonly d: CloneDeps,
    readonly lease: Lease,
    private readonly golden: Golden,
    private readonly resize: boolean,
    /** A reject clone's reason. */
    private readonly rejectWith?: string,
  ) {
    this.now = d.now ?? Date.now;
    this.paths = cmd.clonePaths(d.config.root, lease.index);
    this.view = { jobId: lease.jobId, size: lease.size, index: lease.index, burst: lease.burst, state: 'restoring', assignedAt: this.now(), ...(rejectWith !== undefined ? { reject: true as const } : {}) };
  }

  private set(state: CloneState, extra: Partial<CloneView> = {}) {
    Object.assign(this.view, { state }, extra);
    this.d.log('info', `clone.${state}`, { jobId: this.lease.jobId, index: this.lease.index, size: this.lease.size, ...extra });
  }

  /** Stop the job and tear the clone down (the run's promise settles once it is gone). */
  cancel(why: string) {
    if (this.cancelled || this.view.state === 'tearing-down' || this.view.state === 'done' || this.view.state === 'failed') return;
    this.cancelled = why;
    this.conn?.close();
  }

  private check() {
    if (this.cancelled) throw new Cancelled(`cancelled: ${this.cancelled}`);
  }

  /** The whole life; never rejects. Resolves with the final view. */
  async run(jitConfig: string): Promise<CloneView> {
    let error: string | undefined;
    try {
      await this.restore();
      await this.prep();
      await this.job(jitConfig);
    } catch (e) {
      error = errMsg(e);
    }
    await this.teardown(error);
    return this.view;
  }

  private async restore() {
    const { config: c, exec } = this.d;
    const { cpus, memoryMiB } = CI_SIZES[this.lease.size];
    const t0 = this.now();
    await rm(this.paths.dir, { recursive: true, force: true });
    await mkdir(this.paths.dir, { recursive: true, mode: 0o750 });
    await this.note(`oc-ci: job ${this.lease.jobId}, size ${this.lease.size}, golden ${this.golden.name}, clone ${this.lease.index}`);
    await run(exec, cmd.createOverlay(c, this.golden.disk, this.paths.disk));
    this.check();
    await run(exec, cmd.netUp(c, this.lease.index));
    this.check();
    await run(exec, cmd.startVm(c, this.lease.index, this.golden.name, Math.max(memoryMiB, this.golden.meta.memoryMiB), c.restoreMode), c.restoreTimeoutMs);
    this.check();
    const left = Math.max(c.restoreTimeoutMs - (this.now() - t0), 1000);
    this.conn = await (this.d.reach ?? reachGuest)(this.paths.vsock, c.guestPort, left);
    this.check();
    if (this.resize) await run(exec, cmd.resize(c, this.paths.api, cpus, memoryMiB));
    this.set('prepping', { restoreMs: this.now() - t0 });
  }

  private async prep() {
    const conn = this.conn!;
    conn.send({ op: 'prep', ...freshIdentity(this.lease.index, this.now()), cpus: CI_SIZES[this.lease.size].cpus });
    const m = await conn.next(this.d.config.prepTimeoutMs);
    this.check();
    if (m?.t !== 'prepped') throw new Error(`prep: the guest answered ${m ? (m.t === 'error' ? m.error : m.t) : 'nothing (connection closed)'}`);
    this.set('running', { runningAt: this.now() });
  }

  private async job(jitConfig: string) {
    const conn = this.conn!;
    conn.send(this.rejectWith !== undefined ? { op: 'reject', jitConfig, message: this.rejectWith } : { op: 'run', jitConfig });
    const deadline = (this.view.runningAt ?? this.now()) + this.d.config.jobTimeoutMs;
    let deprecated: string | undefined;
    for (;;) {
      const left = deadline - this.now();
      if (left <= 0) throw new Error(`job ran past ${Math.round(this.d.config.jobTimeoutMs / 60_000)} min`);
      const m = await conn.next(left);
      this.check();
      if (!m) throw new Error('the guest closed the connection before the runner exited');
      if (m.t === 'out') {
        deprecated ??= m.line.match(DEPRECATED)?.[1];
        await this.note(m.line);
      } else if (m.t === 'exit') {
        this.view.exitCode = m.code;
        // The listener exits 0 ("no retry needed") without taking the job, which stays queued.
        if (deprecated) throw new Error(`the golden's runner ${deprecated} is deprecated, GitHub gives it no job: rebuild the golden with a current RUNNER_VERSION`);
        return;
      } else if (m.t === 'error') throw new Error(`guest: ${m.error}`);
    }
  }

  private async teardown(error?: string) {
    this.conn?.close();
    this.set('tearing-down', error ? { error } : {});
    const { config: c, exec } = this.d;
    const problems: string[] = [];
    const step = async (what: string, f: () => Promise<unknown>) => {
      try {
        await f();
      } catch (e) {
        problems.push(`${what}: ${errMsg(e)}`);
      }
    };
    await step('stop', () => run(exec, cmd.stopVm(c, this.lease.index), 60_000));
    await step('net-down', () => run(exec, cmd.netDown(c, this.lease.index)));
    if (error) {
      await this.note(`oc-ci: failed: ${error}`);
      await step('serial', () => this.serialTail());
    }
    await step('log', () => this.keepLog());
    await step('rm', () => rm(this.paths.dir, { recursive: true, force: true }));
    for (const p of problems) this.d.log('warn', 'clone.teardown', { jobId: this.lease.jobId, index: this.lease.index, problem: p });
    const failed = error !== undefined || (this.view.exitCode ?? 0) !== 0;
    this.set(failed ? 'failed' : 'done', { endedAt: this.now() });
  }

  /** One line of the job's log (in the clone's directory until teardown keeps it). */
  private note(line: string) {
    return appendFile(this.paths.log, `${line.endsWith('\n') ? line : `${line}\n`}`).catch(() => {});
  }

  private async serialTail() {
    const s = await stat(this.paths.serial).catch(() => undefined);
    if (!s?.size) return;
    const f = await open(this.paths.serial, 'r');
    try {
      const len = Math.min(s.size, SERIAL_TAIL);
      const buf = Buffer.alloc(len);
      await f.read(buf, 0, len, s.size - len);
      await this.note(`oc-ci: the VM's serial console, last ${len} bytes:\n${buf.toString('utf8')}`);
    } finally {
      await f.close();
    }
  }

  /** Move the job's log to `<root>/logs/<jobId>.log` and keep the newest `keepLogs`. */
  private async keepLog() {
    const dir = path.join(this.d.config.root, 'logs');
    await mkdir(dir, { recursive: true });
    const dst = path.join(dir, `${this.lease.jobId}.log`);
    if (this.d.config.keepLogs === 0) return unlink(this.paths.log).catch(() => {});
    await rename(this.paths.log, dst).catch(() => {});
    await pruneLogs(dir, this.d.config.keepLogs);
  }
}

/** Delete all but the `keep` newest `.log` files in `dir`. */
export async function pruneLogs(dir: string, keep: number): Promise<string[]> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.log'));
  if (names.length <= keep) return [];
  const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await stat(path.join(dir, n)).catch(() => undefined))?.mtimeMs ?? 0 })));
  const gone = withTime.sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1)).slice(keep).map((x) => x.n);
  for (const n of gone) await rm(path.join(dir, n), { force: true });
  return gone;
}
