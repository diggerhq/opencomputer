// The CI queue's work: an autoscaler with GitHub as the queue. What each `workflow_job` event does
// to the organization's jobs and runners, the pass that adds and removes runners, the fail path, and
// the reconcile tick. The Durable Object (durable-object.ts) gives it its storage, the computer,
// GitHub and the clock.
//
// GitHub hands any idle runner to any queued job whose labels it covers. So no job is bound to a
// runner until GitHub says which one it started on (`in_progress`): per pool (the organization and a
// job's exact labels) the queue counts the runners it has starting or idle against the jobs waiting,
// and adds runners (the computer first, then overflow, route.ts) for the jobs not covered, and removes
// the idle ones no job waits for.
//
// An event only records what happened (and fails a job that can never run here); the runners are
// the alarm's (`tick`), so a webhook is answered in GitHub's 10 seconds whatever the computer is doing.
//
// Invariants:
// - Idempotent: a delivery or a job seen before changes nothing; every transition checks the state.
// - A runner row exists before its runner does (`starting`), so an `in_progress` that comes while
//   it is being placed finds it, and no runner of ours is ever unaccounted for.
// - A runner minted and not placed is deleted on GitHub at once; a runner that took no job within
//   RUNNER_START_MS is removed (its cloud runner ended), and its jobs counted again.
// - oc-ci's key for a clone is its runner's name: unique, so `duplicate` never means "assigned".
// - A failed job never runs a user step on a runner meant for it: it gets a reject runner (calvin
//   `ci-assign` with `reject`, whose job-started hook exits 1) and a failing check run, or the check
//   run alone where the computer cannot take a reject.
// - The computer is leased busy while any runner holds units on it (ComputerRpc.ciLease).
// - Every cloud runner is ended and metered once (OverflowLauncher.finish), under the job it ran or,
//   when none is known, under minus its runner number; a finish that fails is retried on the next
//   tick. Until then it reserves its projected cost against the cap (overflowReserveUsd); a free one
//   (below) is ended and never metered, and reserves nothing.
// - Overflow is free while the computer prepares its first golden (oc-ci refuses an assign with "no
//   golden image", or is not up yet), for at most WARMUP_FREE_MS from when the queue first saw it so;
//   never once a job runner was placed on the computer.
// - A job waits at most its deadline (WAIT_MS) while it has no runner, and RUNNER_START_MS more while
//   runners placed for it fail to come up; then it fails with a reason.

import type { CiAnswer, CiAsk, CiReadiness } from "../computer/contract.js";
import type { CiJobEvent, CiJobOutcome } from "./contract.js";
import type { CiGitHub } from "./github-runners.js";
import { type OverflowLauncher, overflowReserveUsd } from "./overflow.js";
import { type ComputerView, type Eligibility, type FailCode, SIZE_UNITS, WAIT_MS, dashboardCode, failMessage, rejectText, route } from "./route.js";
import type { CiJob, CiJobStore, CiRunner, CiRunnerPatch, RunnerKind, RunnerState } from "./store.js";

/** A runner placed that took no job within this is removed: it never came online (or no job is left for it). */
export const RUNNER_START_MS = 5 * 60_000;
/** A runner row left `starting` this long was lost mid-placement (the object restarted). */
export const STARTING_LOST_MS = 15 * 60_000;
/** GitHub's longest job on a self-hosted runner we allow (the default `timeout-minutes`, 360) and some. */
export const RUN_TIMEOUT_MS = 6 * 60 * 60_000 + 15 * 60_000;
/** A reject runner's job that GitHub never reports completed. */
export const REJECT_TIMEOUT_MS = 30 * 60_000;
/** How often the pass runs while jobs wait; the reconcile tick while anything is active; the computer's busy lease. */
export const RETRY_MS = 15_000;
export const TICK_MS = 60_000;
export const LEASE_MS = 15 * 60_000;
/** Lost webhooks: GitHub is asked about a job queued this long, or running, at most every CHECK_MS, CHECKS_PER_TICK at a time. */
export const CHECK_AFTER_MS = 2 * 60_000;
export const CHECK_MS = 5 * 60_000;
export const CHECKS_PER_TICK = 10;
/** Overflow is free while the computer prepares its first golden (~10 minutes), for at most this from when the queue first saw it preparing. */
export const WARMUP_FREE_MS = 2 * 60 * 60_000;
/**
 * Overflow launches a scale-up pass runs at once: each takes seconds while the runner boots, so a burst
 * of 80 jobs one at a time waited 5 minutes for its last. Few enough to stay under AWS's API rates.
 */
export const OVERFLOW_LAUNCHES = 6;

export interface CiComputer {
  ciPrepare(wake: boolean): Promise<CiReadiness>;
  ciAsk(req: CiAsk): Promise<CiAnswer>;
  ciLease(until: number): Promise<void>;
}

export interface CiRouterDeps {
  store: CiJobStore;
  accountId: string;
  github: CiGitHub;
  computer: CiComputer;
  eligibility(): Promise<{ eligibility: Eligibility; overflowCapUsd: number }>;
  overflow: OverflowLauncher;
  appUrl: string;
  now(): number;
  log(level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>): void;
  /** False (CI_ON_COMPUTERS=off): no job or reject runner goes to the computer, which is never asked; overflow takes every job, free. */
  onComputers?: boolean;
  /** Test seam: a new runner's name (unique). */
  runnerName?(location: "computer" | "overflow"): string;
}

/** What GitHub said of a job: a webhook, or its job API when the webhook never came. */
type JobNews = Pick<CiJobEvent, "jobId" | "runnerId" | "runnerName" | "conclusion">;

type Placed = "placed" | "full" | { reason: string; unsupportedSize?: true; attemptOnly?: true; preparing?: true };

/** oc-ci with no golden yet (computer src/ci/service.ts), or not up yet (the host's ci-link.ts): CI was just turned on. */
const preparingError = (error: string | undefined) => !!error && (error.startsWith("no golden image") || error.startsWith("oc-ci is not reachable"));

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What one job of a scale-up pass learns for the others. */
interface PassState {
  computer: ComputerView;
  /** oc-ci answered `full`. */
  hostFull: boolean;
  /** Sizes the computer's golden does not serve (`unsupported-size`), with oc-ci's words. */
  unsupported: Map<string, string>;
  /** The first overflow refusal. */
  overflowRefused?: { reason: string; code?: string };
}

/** Runs at most `n` of the functions it is given at once. */
function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return async (fn) => {
    // A finished one hands its place to the next waiting, so none slips in between.
    if (active < n) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

export class CiRouter {
  private pumping: Promise<void> | undefined;
  private pumpAgain = false;

  constructor(private readonly d: CiRouterDeps) {}

  private get store() {
    return this.d.store;
  }

  async event(e: CiJobEvent): Promise<CiJobOutcome> {
    const now = this.d.now();
    if (!this.store.takeDelivery(e.deliveryId, now)) return { outcome: "duplicate" };
    switch (e.action) {
      case "queued":
        return this.queued(e, now);
      case "in_progress":
        return this.started(e, now);
      case "completed":
        return this.completed(e, now);
    }
  }

  private async queued(e: CiJobEvent, now: number): Promise<CiJobOutcome> {
    const taken = this.store.insert({
      jobId: e.jobId,
      runId: e.runId,
      installationId: e.installationId,
      org: e.org,
      repository: e.repository,
      privateRepository: e.privateRepository,
      headSha: e.headSha,
      labels: e.labels,
      size: e.size,
      units: SIZE_UNITS[e.size],
      queuedAt: now,
      deadline: now + WAIT_MS,
      workflow: e.workflowName ?? null,
      jobName: e.jobName ?? null,
      url: e.htmlUrl ?? null,
    });
    if (!taken) return { outcome: "duplicate", state: this.store.get(e.jobId)?.state };
    this.d.log("info", "ci.job_queued", { accountId: this.d.accountId, jobId: e.jobId, repository: e.repository, size: e.size });
    const job = this.store.get(e.jobId)!;
    if (!e.org) await this.fail(job, "personal_account");
    else if (!e.privateRepository) await this.fail(job, "public_repository");
    return { outcome: "taken", state: this.store.get(e.jobId)?.state };
  }

  /** Our runner the news names, by name or GitHub's id. */
  private runnerOf(n: JobNews): CiRunner | null {
    return (n.runnerName ? this.store.runnerNamed(n.runnerName) : null) ?? (n.runnerId ? this.store.runnerByGitHubId(n.runnerId) : null);
  }

  /** GitHub started the job on a runner: ours (it is busy with it, and the job runs there) or another. */
  private async started(n: JobNews, now: number): Promise<CiJobOutcome> {
    const runner = this.runnerOf(n);
    if (runner && runner.state !== "gone") {
      this.store.updateRunner(runner.id, { state: "busy", jobId: n.jobId, startedAt: now, githubId: n.runnerId ?? runner.githubId });
    }
    const job = this.store.get(n.jobId);
    if (!job) return { outcome: "ignored" };
    if (!runner) {
      // Not one of ours: it waits for nothing here any more.
      if (job.state === "queued" || (job.state === "rejecting" && job.startedAt === null)) {
        this.store.update(job.jobId, { state: "done", endedAt: now, reason: job.state === "queued" ? "ran on another runner" : job.reason });
      }
      return { outcome: "taken", state: this.store.get(job.jobId)?.state };
    }
    const where = { runnerId: n.runnerId ?? runner.githubId, runnerName: runner.name, startedAt: now };
    if (runner.kind === "reject") {
      if (job.state === "queued") {
        // A reject runner covers any job with its labels: the job that takes it fails with the reason it carries.
        const failed = runner.rejectFor !== null ? this.store.get(runner.rejectFor) : null;
        this.store.update(job.jobId, {
          ...where,
          state: "rejecting",
          endedAt: now,
          reason: failed?.reason ?? "it took a reject runner",
          failCode: failed?.failCode ?? "no_slot",
          rejectText: failed?.rejectText ?? null,
        });
      } else if (job.state === "rejecting" || job.state === "failed") {
        this.store.update(job.jobId, where);
      }
    } else if (job.state === "queued") {
      this.store.update(job.jobId, { ...where, state: "running", ranOn: runner.location, assignedAt: runner.placedAt ?? runner.createdAt, reason: null });
    } else if (job.state === "rejecting" || job.state === "failed") {
      // A job OpenComputer failed that GitHub still gave a runner: it stays failed, with where it ran.
      this.store.update(job.jobId, { ...where, ranOn: runner.location });
    }
    this.d.log("info", "ci.job_started", { accountId: this.d.accountId, jobId: job.jobId, runner: runner.name, location: runner.location, kind: runner.kind });
    return { outcome: "taken", state: this.store.get(job.jobId)?.state };
  }

  private async completed(n: JobNews, now: number): Promise<CiJobOutcome> {
    const job = this.store.get(n.jobId);
    let runner = this.runnerOf(n);
    if (!runner && job) {
      const bound = this.store.runnerOfJob(job.jobId);
      if (bound && bound.state === "busy") runner = bound;
    }
    // A JIT runner runs one job: the runner that ran it is done, and its slot or cloud runner with it.
    if (runner && runner.state !== "gone" && (runner.jobId === null || runner.jobId === n.jobId)) {
      if (runner.jobId === null) this.store.updateRunner(runner.id, { jobId: n.jobId });
      await this.retire(runner, "its job completed", true);
    }
    if (!job) return { outcome: "ignored" };
    if (job.state === "done") return { outcome: "duplicate", state: "done" };
    this.store.update(job.jobId, {
      state: "done",
      endedAt: now,
      ...(n.conclusion !== undefined ? { conclusion: n.conclusion } : {}),
      ...(job.state === "queued" ? (runner ? { ranOn: runner.location, runnerName: runner.name } : { reason: "completed elsewhere" }) : {}),
    });
    return { outcome: "taken", state: "done" };
  }

  /**
   * Deletes the runner on GitHub (one GitHub already removed is fine). When GitHub will not (a job runs
   * on it, or GitHub failed), the runner is kept busy, counted, from the states given, with `patch`, and
   * the tick asks again: a runner still registered may still take a job, and its clone still holds units.
   */
  private async unregister(r: CiRunner, from: RunnerState[], patch: CiRunnerPatch = {}): Promise<boolean> {
    if (r.githubId === null) return true;
    try {
      await this.d.github.deleteRunner({ org: r.org, installationId: r.installationId, runnerId: r.githubId });
      return true;
    } catch (error) {
      const now = this.d.now();
      this.store.updateRunner(r.id, { state: "busy", checkedAt: now, ...patch }, from);
      this.d.log("info", "ci.runner_kept", { accountId: this.d.accountId, runner: r.name, message: errText(error) });
      return false;
    }
  }

  /**
   * The runner is done: gone, its GitHub runner removed, its cloud runner ended. One that ran its job
   * (`ranItsJob`) removed itself and cannot take another, so it is gone whatever GitHub answers; any
   * other is gone only once GitHub deleted it.
   */
  private async retire(r: CiRunner, reason: string, ranItsJob = false): Promise<void> {
    if (ranItsJob) {
      if (!this.store.updateRunner(r.id, { state: "gone", endedAt: this.d.now(), reason }, ["starting", "pending", "busy"])) return;
      if (r.githubId !== null) {
        await this.d.github.deleteRunner({ org: r.org, installationId: r.installationId, runnerId: r.githubId }).catch((error) =>
          this.d.log("warn", "ci.runner_delete_failed", { runner: r.name, message: errText(error) }),
        );
      }
    } else {
      if (!(await this.unregister(r, ["starting", "pending", "busy"]))) return;
      if (!this.store.updateRunner(r.id, { state: "gone", endedAt: this.d.now(), reason }, ["starting", "pending", "busy"])) return;
    }
    await this.endOverflow(r.id);
  }

  /**
   * Removes an idle runner: deleted on GitHub, then gone (its slot freed, its cloud runner ended).
   * False when GitHub would not delete it: a job took it (its `in_progress` is on the way) or GitHub
   * failed; it is busy then, and the tick asks again.
   */
  private async remove(r: CiRunner, reason: string): Promise<boolean> {
    const now = this.d.now();
    if (!(await this.unregister(r, ["pending", "busy"], r.state === "pending" ? { startedAt: now } : {}))) return false;
    if (!this.store.updateRunner(r.id, { state: "gone", endedAt: now, reason }, ["pending", "busy"])) return false;
    this.d.log("info", "ci.runner_removed", { accountId: this.d.accountId, runner: r.name, location: r.location, reason });
    await this.endOverflow(r.id);
    return true;
  }

  /** Ends and meters a gone runner's cloud runner; kept for the next tick when overflow could not. */
  private async endOverflow(runnerId: number): Promise<void> {
    const r = this.store.runner(runnerId);
    if (!r?.overflowRef || r.state !== "gone") return;
    const ref = r.overflowRef;
    const jobId = r.jobId ?? -r.id;
    try {
      await this.d.overflow.finish?.({ accountId: this.d.accountId, jobId, size: r.size, ref, ...(r.free ? { free: true } : {}) });
      this.store.updateRunner(r.id, { overflowRef: null });
    } catch (error) {
      this.d.log("warn", "ci.overflow_finish_failed", { accountId: this.d.accountId, runner: r.name, jobId, message: errText(error) });
    }
  }

  /** What the organization's cloud runners not yet metered may cost: each at least RESERVE_MINUTES of its size; free ones nothing. */
  overflowReservedUsd(now: number): number {
    // Launches still in flight (no ref yet) count too: a pass runs OVERFLOW_LAUNCHES at once.
    const launching = this.store.runnersIn("starting").filter((r) => r.location === "overflow" && r.overflowRef === null);
    const total = [...this.store.runnersWithOverflow(), ...launching]
      .filter((r) => !r.free)
      .reduce((sum, r) => sum + overflowReserveUsd(r.size, (r.endedAt ?? now) - r.createdAt), 0);
    return Math.round(total * 1e6) / 1e6;
  }

  /** Add and remove runners; one pass at a time, and one more when asked during it. */
  pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return this.pumping;
    }
    this.pumping = (async () => {
      do {
        this.pumpAgain = false;
        await this.pass();
      } while (this.pumpAgain);
    })().finally(() => {
      this.pumping = undefined;
    });
    return this.pumping;
  }

  /**
   * Reject runners wanted: failed jobs with a reject message whose reject runner has not come, oldest
   * first. None while jobs of the pool wait: GitHub could give the reject runner to one of them (which
   * would fail), so the failed job waits with them, and may run on a runner placed for them.
   */
  private rejectDemand(now: number, waiting = this.store.inState("queued")): CiJob[] {
    const busy = new Set(waiting.map((j) => j.pool));
    return this.store.inState("rejecting").filter((j) => j.startedAt === null && !busy.has(j.pool) && now - (j.endedAt ?? j.queuedAt) < REJECT_TIMEOUT_MS);
  }

  private async pass(): Promise<void> {
    await this.trim();
    const now = this.d.now();
    const waiting = this.store.inState("queued");
    const live = this.store.runnersIn("starting", "pending");
    // Per pool, the oldest jobs are covered by its runners; the rest want one. A job past its deadline and the
    // runner start time is not covered: whatever runner is up for its pool, it has waited long enough.
    const uncovered: CiJob[] = [];
    const byPool = new Map<string, CiJob[]>();
    for (const j of waiting) {
      if (now >= j.deadline + RUNNER_START_MS) uncovered.push(j);
      else byPool.set(j.pool, [...(byPool.get(j.pool) ?? []), j]);
    }
    for (const [pool, jobs] of byPool) {
      const supply = live.filter((r) => r.kind === "job" && r.pool === pool).length;
      uncovered.push(...jobs.slice(supply));
    }
    uncovered.sort((a, b) => a.queuedAt - b.queuedAt || a.jobId - b.jobId);
    if (uncovered.length) await this.scaleUp(uncovered);
    await this.placeRejects();
  }

  /** Idle runners no waiting job needs: overflow first (it costs), then the newest. */
  private async trim(): Promise<void> {
    const now = this.d.now();
    const waiting = new Map<string, number>();
    for (const j of this.store.inState("queued")) waiting.set(j.pool, (waiting.get(j.pool) ?? 0) + 1);
    const rejects = new Map<string, number>();
    for (const j of this.rejectDemand(now)) rejects.set(j.pool, (rejects.get(j.pool) ?? 0) + 1);
    const live = this.store.runnersIn("starting", "pending");
    const pools = new Set(live.map((r) => `${r.kind}\n${r.pool}`));
    for (const key of pools) {
      const [kind, pool] = key.split("\n") as [RunnerKind, string];
      const mine = live.filter((r) => r.kind === kind && r.pool === pool);
      let surplus = mine.length - ((kind === "job" ? waiting : rejects).get(pool) ?? 0);
      const removable = mine
        .filter((r) => r.state === "pending")
        .sort((a, b) => Number(b.location === "overflow") - Number(a.location === "overflow") || b.createdAt - a.createdAt || b.id - a.id);
      for (const r of removable) {
        if (surplus <= 0) break;
        surplus--;
        await this.remove(r, "no job waits for it");
      }
    }
  }

  private async scaleUp(uncovered: CiJob[]): Promise<void> {
    let eligibility: Eligibility;
    let capUsd = 0;
    try {
      ({ eligibility, overflowCapUsd: capUsd } = await this.d.eligibility());
    } catch (error) {
      this.d.log("warn", "ci.eligibility_failed", { accountId: this.d.accountId, message: errText(error) });
      eligibility = { kind: "unknown" };
    }
    let computer: ComputerView = { state: this.d.onComputers === false ? "off" : "waking" };
    if (eligibility.kind === "eligible" && computer.state !== "off") computer = await this.d.computer.ciPrepare(true).catch((error): ComputerView => ({ state: "unavailable", reason: errText(error) }));
    this.computerView = computer;
    const shared: PassState = { computer, hostFull: false, unsupported: new Map() };
    // Decisions are taken one job at a time, oldest first (the computer's slots are counted as they are
    // taken); only overflow launches, seconds each while the runner boots, overlap, OVERFLOW_LAUNCHES at once.
    let turn: Promise<unknown> = Promise.resolve();
    const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = turn.then(fn);
      turn = run.catch(() => {});
      return run;
    };
    const launches = limiter(OVERFLOW_LAUNCHES);
    await Promise.all(uncovered.map((job) => this.placeJob(job, eligibility, capUsd, shared, serial, launches)));
  }

  /** One job of a scale-up pass: up to three tries at the computer, overflow, a wait or a failure. */
  private async placeJob(
    job: CiJob,
    eligibility: Eligibility,
    capUsd: number,
    shared: PassState,
    serial: <T>(fn: () => Promise<T>) => Promise<T>,
    launches: <T>(fn: () => Promise<T>) => Promise<T>,
  ): Promise<void> {
    let attemptRefusal: string | undefined;
    let overflowRefused: string | undefined;
    let overflowCode: string | undefined;
    let step = 0;
    const decide = async (): Promise<"done" | "again" | { free: boolean }> => {
        if (this.store.get(job.jobId)?.state !== "queued") return "done";
        const now = this.d.now();
        const refusal = shared.unsupported.get(job.size) ?? attemptRefusal;
        const view: ComputerView = refusal !== undefined ? { state: "unavailable", reason: refusal } : shared.computer;
        const failCodeOf = () =>
          eligibility.kind === "eligible" ? (eligibility.overflow || overflowCode ? (overflowCode ?? "overflow_unavailable") : "overflow_off") : undefined;
        // Runners placed for it past its deadline that never came up: no more.
        if (now >= job.deadline + RUNNER_START_MS && eligibility.kind === "eligible") {
          await this.fail(job, "no_slot", overflowRefused ?? "no runner came online for it", view, failCodeOf());
          return "done";
        }
        const r = route({ eligibility, computer: view, units: job.units, usedUnits: this.store.usedUnits(), hostFull: shared.hostFull, overflowRefused, now, deadline: job.deadline });
        if (r.action === "wait") {
          if (job.reason !== r.why) this.store.update(job.jobId, { reason: r.why });
          return "done";
        }
        if (r.action === "fail") {
          // The dashboard's reason for a job that found no slot: overflow off, or why overflow did not take it.
          await this.fail(job, r.code, r.detail, view, r.code === "no_slot" ? failCodeOf() : undefined);
          return "done";
        }
        if (r.action === "overflow") return { free: r.free === true };
        const placed = await this.placeOnComputer(job, "job");
        if (placed === "placed") return "done";
        if (placed === "full") shared.hostFull = true;
        else if (placed.unsupportedSize) shared.unsupported.set(job.size, placed.reason);
        else if (placed.attemptOnly) attemptRefusal = placed.reason;
        else shared.computer = this.computerView = placed.preparing ? this.preparing(placed.reason) : { state: "unavailable", reason: placed.reason };
        return "again";
    };
    while (step < 3) {
      // A refused assign tries again in the same turn, before the next job's.
      const next = await serial(async () => {
        let d: Awaited<ReturnType<typeof decide>> = "again";
        while (d === "again" && step++ < 3) d = await decide();
        return d;
      });
      if (next === "done" || next === "again") return;
      // Overflow refused once in this pass (billing, AWS quota or throttling): the rest wait for the next
      // pass (RETRY_MS) rather than each asking again.
      const launched = await launches(async () =>
        shared.overflowRefused ?? (this.store.get(job.jobId)?.state === "queued" ? await this.launch(job, capUsd, next.free) : ("placed" as const)),
      );
      if (launched === "placed") return;
      shared.overflowRefused ??= launched;
      overflowRefused = launched.reason;
      overflowCode = launched.code;
    }
  }

  /**
   * The computer preparing its first golden: `preparing` (free overflow) within WARMUP_FREE_MS of when
   * the queue first saw it so (kept in storage), else `unavailable`. A computer that ever took a job is
   * past its first golden.
   */
  private preparing(reason: string): ComputerView {
    const now = this.d.now();
    let since = Number(this.store.setting("warmup_since") ?? NaN);
    if (!Number.isFinite(since)) {
      since = this.store.placedOnComputer() ? 0 : now;
      this.store.put("warmup_since", String(since));
      if (since) this.d.log("info", "ci.computer_preparing", { accountId: this.d.accountId, reason, freeUntil: since + WARMUP_FREE_MS });
    }
    return now - since < WARMUP_FREE_MS ? { state: "preparing", reason } : { state: "unavailable", reason };
  }

  /** The computer as the last pass saw it, for reject runners. */
  private computerView: ComputerView | undefined;

  private newRunner(job: CiJob, kind: RunnerKind, location: "computer" | "overflow", free = false): CiRunner {
    const name = this.d.runnerName?.(location) ?? `${location === "computer" ? "opencomputer" : "oc-ovf"}-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    return this.store.insertRunner({
      name,
      kind,
      location,
      slotKey: location === "computer" ? name : null,
      org: job.org ?? "",
      installationId: job.installationId,
      pool: job.pool,
      labels: job.labels,
      size: job.size,
      units: location === "computer" && kind === "job" ? SIZE_UNITS[job.size] : 0,
      createdAt: this.d.now(),
      ...(kind === "reject" ? { rejectFor: job.jobId } : {}),
      ...(free ? { free } : {}),
    });
  }

  /** Mint a runner with the job's labels and hand it to the computer (a reject runner with its message). */
  private async placeOnComputer(job: CiJob, kind: RunnerKind): Promise<Placed> {
    // Public repositories fail on `queued` and never wait; this keeps it so should one ever be queued.
    if (!job.privateRepository || !job.org) return { reason: "a public repository never gets a runner" };
    const row = this.newRunner(job, kind, "computer");
    const gone = (reason: string) => this.store.updateRunner(row.id, { state: "gone", endedAt: this.d.now(), reason });
    let runner: { runnerId: number; name: string; encodedJitConfig: string };
    try {
      runner = await this.d.github.jitRunner({ org: job.org, installationId: job.installationId, name: row.name, labels: job.labels });
    } catch (error) {
      gone("not minted");
      this.d.log("warn", "ci.jit_failed", { accountId: this.d.accountId, jobId: job.jobId, message: errText(error) });
      return { reason: `GitHub refused a runner (${errText(error)})` };
    }
    this.store.updateRunner(row.id, { githubId: runner.runnerId });
    const answer = await this.d.computer
      .ciAsk({ t: "ci-assign", jobId: row.slotKey!, size: job.size, jitConfig: runner.encodedJitConfig, ...(kind === "reject" ? { reject: job.rejectText ?? "" } : {}) })
      .catch((error): CiAnswer => ({ ok: false, code: "unavailable", error: errText(error) }));
    const minted = { ...row, githubId: runner.runnerId };
    if (answer.ok) {
      const now = this.d.now();
      // Gone while it was placed (the tick took it for lost): its clone is up, so its GitHub runner goes, or it is kept and counted.
      if (!this.store.updateRunner(row.id, { state: "pending", placedAt: now }, ["starting"]) && this.store.runner(row.id)?.state === "gone") await this.unregister(minted, ["gone"]);
      // It has its golden: no free overflow from now on.
      if (kind === "job" && this.store.setting("warmup_since") !== "0") this.store.put("warmup_since", "0");
      this.d.log("info", "ci.runner_placed", { accountId: this.d.accountId, runner: row.name, kind, forJob: job.jobId, size: job.size, index: answer.index, usedUnits: this.store.usedUnits() });
      await this.lease();
      return "placed";
    }
    // No clone: a GitHub runner that would not go is kept (holding no units) until the tick deletes it.
    if (await this.unregister(minted, ["starting"], { units: 0 })) gone(`refused: ${answer.code ?? "no"}`);
    this.d.log("info", "ci.assign_refused", { accountId: this.d.accountId, jobId: job.jobId, runner: row.name, code: answer.code, error: answer.error });
    if (answer.code === "full" || answer.code === "no-memory") return "full";
    const reason = answer.error ?? `the computer answered ${answer.code ?? "no"}`;
    // `duplicate`: oc-ci has a live clone under this runner's name. Names are unique, so this is not ours to use: only this attempt failed.
    if (answer.code === "duplicate") return { reason, attemptOnly: true };
    if (answer.code === "unsupported-size") return { reason, unsupportedSize: true };
    return answer.code === "unavailable" && preparingError(answer.error) ? { reason, preparing: true } : { reason };
  }

  /** A cloud runner with the job's labels, when overflow admits it; `free` ones are not asked of billing (the computer is preparing). */
  private async launch(job: CiJob, capUsd: number, free: boolean): Promise<"placed" | { reason: string; code?: string }> {
    if (!job.org) return { reason: "no organization" };
    const now = this.d.now();
    const reservedUsd = this.overflowReservedUsd(now);
    const row = this.newRunner(job, "job", "overflow", free);
    const launched = await this.d.overflow
      .launch({ accountId: this.d.accountId, org: job.org, installationId: job.installationId, jobId: row.id, name: row.name, size: job.size, labels: job.labels, capUsd, reservedUsd, ...(free ? { free } : {}) })
      .catch((error) => ({ outcome: "unavailable" as const, reason: errText(error), code: "overflow_unavailable" }));
    if (launched.outcome !== "launched") {
      this.store.updateRunner(row.id, { state: "gone", endedAt: this.d.now(), reason: `refused: ${launched.reason}` });
      return { reason: launched.reason, ...(launched.code ? { code: launched.code } : {}) };
    }
    // Its ref is kept whatever happened meanwhile: a runner that already ran its job (or was removed) is ended now.
    this.store.updateRunner(row.id, { overflowRef: launched.ref, ...(launched.runnerId !== undefined ? { githubId: launched.runnerId } : {}) });
    if (!this.store.updateRunner(row.id, { state: "pending", placedAt: this.d.now() }, ["starting"])) await this.endOverflow(row.id);
    this.d.log("info", "ci.runner_launched", { accountId: this.d.accountId, runner: row.name, forJob: job.jobId, size: job.size, ...(free ? { free } : {}) });
    return "placed";
  }

  /** Reject runners for failed jobs that want one; a job the computer cannot take one for is left to its check run. */
  private async placeRejects(): Promise<void> {
    const now = this.d.now();
    const demand = this.rejectDemand(now);
    if (!demand.length) return;
    const live = this.store.runnersIn("starting", "pending").filter((r) => r.kind === "reject");
    const byPool = new Map<string, CiJob[]>();
    for (const j of demand) byPool.set(j.pool, [...(byPool.get(j.pool) ?? []), j]);
    for (const [pool, jobs] of byPool) {
      const supply = live.filter((r) => r.pool === pool).length;
      for (const job of jobs.slice(supply)) {
        let view = this.computerView;
        if (this.d.onComputers === false) view = { state: "off" };
        else if (view?.state !== "ready") view = this.computerView = await this.d.computer.ciPrepare(false).catch((error): ComputerView => ({ state: "unavailable", reason: errText(error) }));
        const placed = view.state === "ready" ? await this.placeOnComputer(job, "reject") : { reason: "the computer is not up" };
        if (placed !== "placed") {
          this.store.update(job.jobId, { state: "failed" });
          this.d.log("warn", "ci.reject_refused", { accountId: this.d.accountId, jobId: job.jobId, reason: placed === "full" ? "full" : placed.reason });
        }
      }
    }
  }

  /** Fail the job: a failing check run, and a reject runner (the next pass places it) where the computer can take one. */
  async fail(job: CiJob, code: FailCode, detail?: string, computer?: ComputerView, failCode?: string): Promise<void> {
    const now = this.d.now();
    const m = failMessage(code, this.d.appUrl, detail);
    // A personal account or a public repository has no runner of ours to take it; nor does a computer that is not up,
    // or one whose oc-ci is off (not Max, CI off: the marker removed it). There the check run alone says why.
    let reject = !!job.org && job.privateRepository && code !== "not_max" && code !== "ci_disabled";
    if (reject && this.d.onComputers === false) reject = false;
    else if (reject) {
      const ready = computer?.state === "ready" ? computer : await this.d.computer.ciPrepare(false).catch(() => null);
      reject = ready?.state === "ready";
    }
    this.store.update(job.jobId, {
      state: reject ? "rejecting" : "failed",
      reason: `${m.title}. ${m.text}`,
      failCode: failCode ?? dashboardCode(code),
      rejectText: rejectText(m),
      endedAt: now,
    });
    this.d.log("info", "ci.job_failed", { accountId: this.d.accountId, jobId: job.jobId, code, ...(detail ? { detail } : {}) });
    await this.d.github.failCheck({ installationId: job.installationId, repository: job.repository, headSha: job.headSha }, m);
  }

  /**
   * The alarm: remove runners that never took a job, end runs past every timeout, ask GitHub about
   * jobs whose webhooks may be lost, add and remove runners, keep the computer's lease. Returns when
   * to run again (null: nothing to watch).
   */
  async tick(): Promise<number | null> {
    let now = this.d.now();
    for (const r of this.store.runnersIn("starting")) {
      if (now - r.createdAt < STARTING_LOST_MS) continue;
      // Lost mid-placement (the object restarted): whatever was placed is not tracked; its GitHub runner goes.
      this.d.log("warn", "ci.runner_lost", { accountId: this.d.accountId, runner: r.name, location: r.location });
      await this.retire(r, "lost while being placed");
    }
    for (const r of this.store.runnersIn("pending")) {
      if (now - (r.placedAt ?? r.createdAt) < RUNNER_START_MS) continue;
      if (await this.remove(r, "it never took a job")) this.d.log("warn", "ci.runner_start_timed_out", { accountId: this.d.accountId, runner: r.name, location: r.location });
    }
    for (const r of this.store.runnersIn("busy")) {
      const job = r.jobId !== null ? this.store.get(r.jobId) : null;
      if (now - (r.startedAt ?? r.createdAt) >= RUN_TIMEOUT_MS) {
        await this.retire(r, "timed out");
        if (job?.state === "running") this.store.update(job.jobId, { state: "done", endedAt: now, reason: "timed out" });
        this.d.log("warn", "ci.run_timed_out", { accountId: this.d.accountId, runner: r.name, jobId: r.jobId });
        continue;
      }
      // A job we do not follow (or one that ended with its runner unknown): GitHub deletes a runner only when no job runs on it.
      const followed = job?.state === "running";
      if (followed || now - (r.checkedAt ?? r.startedAt ?? r.createdAt) < CHECK_MS) continue;
      this.store.updateRunner(r.id, { checkedAt: now });
      await this.remove(r, "its job is over");
    }
    for (const job of this.store.inState("running")) {
      if (now - (job.startedAt ?? job.queuedAt) < RUN_TIMEOUT_MS) continue;
      this.store.update(job.jobId, { state: "done", endedAt: now, reason: "timed out" });
      this.d.log("warn", "ci.run_timed_out", { accountId: this.d.accountId, jobId: job.jobId });
    }
    await this.check(now);
    // Cloud runners gone and not yet metered (finishes that failed).
    for (const r of this.store.runnersWithOverflow()) if (r.state === "gone") await this.endOverflow(r.id);
    for (const job of this.store.inState("rejecting")) {
      if (now - (job.endedAt ?? job.queuedAt) >= REJECT_TIMEOUT_MS) this.store.update(job.jobId, { state: "done", endedAt: now });
    }
    await this.pump();
    await this.lease();
    now = this.d.now();
    this.store.purge(now);
    return this.nextTick(now);
  }

  /** When the alarm should run next, as `tick` returns it. */
  private nextTick(now: number): number | null {
    const waiting = this.store.inState("queued");
    if (waiting.length) return Math.min(now + RETRY_MS, ...waiting.map((j) => j.deadline).filter((d) => d > now));
    const active =
      this.store.runnersIn("starting", "pending", "busy").length > 0 ||
      this.store.count("running", "rejecting") > 0 ||
      this.store.runnersWithOverflow().length > 0 ||
      this.store.setting("leased") === "1";
    return active ? now + TICK_MS : null;
  }

  /** When an event wants the alarm: at once when jobs wait or runners are idle (there may be a surplus), else on the tick while anything is active. */
  wakeAt(now: number): number | null {
    if (this.store.count("queued") > 0 || this.store.runnersIn("starting", "pending").length > 0 || this.rejectDemand(now).length > 0) return now;
    return this.nextTick(now) === null ? null : now + TICK_MS;
  }

  /** Lost webhooks: GitHub is asked how jobs waiting a while, and running ones, are doing. */
  private async check(now: number): Promise<void> {
    const job = this.d.github.job?.bind(this.d.github);
    if (!job) return;
    const due = [...this.store.inState("queued").filter((j) => now - j.queuedAt >= CHECK_AFTER_MS), ...this.store.inState("running")]
      .filter((j) => j.checkedAt === null || now - j.checkedAt >= CHECK_MS)
      .sort((a, b) => (a.checkedAt ?? 0) - (b.checkedAt ?? 0) || a.queuedAt - b.queuedAt)
      .slice(0, CHECKS_PER_TICK);
    for (const j of due) {
      this.store.update(j.jobId, { checkedAt: now });
      let seen;
      try {
        seen = await job({ installationId: j.installationId, repository: j.repository, jobId: j.jobId });
      } catch (error) {
        this.d.log("warn", "ci.job_check_failed", { accountId: this.d.accountId, jobId: j.jobId, message: errText(error) });
        continue;
      }
      const news: JobNews = { jobId: j.jobId, ...(seen?.runnerId ? { runnerId: seen.runnerId } : {}), ...(seen?.runnerName ? { runnerName: seen.runnerName } : {}) };
      if (seen === null || seen.status === "completed") {
        this.d.log("warn", "ci.job_completed_unseen", { accountId: this.d.accountId, jobId: j.jobId, known: seen !== null });
        await this.completed({ ...news, conclusion: seen?.conclusion ?? null }, this.d.now());
      } else if (seen.status === "in_progress" && j.state === "queued") {
        this.d.log("warn", "ci.job_started_unseen", { accountId: this.d.accountId, jobId: j.jobId });
        await this.started(news, this.d.now());
      }
    }
  }

  /** The computer is busy while units are held on it; told once when they are all free. */
  private async lease(): Promise<void> {
    const busy = this.store.usedUnits() > 0;
    const was = this.store.setting("leased") === "1";
    if (!busy && !was) return;
    await this.d.computer
      .ciLease(busy ? this.d.now() + LEASE_MS : 0)
      .then(() => this.store.put("leased", busy ? "1" : "0"))
      .catch((error) => this.d.log("warn", "ci.lease_failed", { accountId: this.d.accountId, message: errText(error) }));
  }
}
