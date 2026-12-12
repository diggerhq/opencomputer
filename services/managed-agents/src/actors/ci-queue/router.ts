// The CI queue's work (work 168 PR 4): what each `workflow_job` event does to the organization's
// jobs, the pass that routes queued jobs (route.ts), the fail path, and the reaper. The Durable
// Object (durable-object.ts) gives it its storage, the computer, GitHub and the clock.
//
// GitHub gives a queued job to any idle runner whose labels cover it, not to the runner minted
// "for" it, so the queue counts runners against jobs and corrects itself on `in_progress`: the job
// that started on a runner takes that runner (and its units) from the job it was minted for, which
// takes the starter's runner in turn or goes back to waiting.
//
// An event only records what happened (and fails a job that can never run here); routing is the
// alarm's (`tick`), so a webhook is answered in GitHub's 10 seconds whatever the computer is doing.
//
// Invariants:
// - Idempotent: a delivery or a job seen before changes nothing; every transition checks the state.
// - A failed job never runs a user step: it gets a reject runner (calvin `ci-assign` with `reject`,
//   whose job-started hook exits 1) and a failing check run, or the check run alone where the
//   computer cannot take a reject.
// - A runner minted and not handed to the computer is deleted on GitHub at once.
// - An `assigned` job holds a runner minted for it (runnerId set): a swap never hands on a runner that does not exist.
// - The computer is leased busy while any job holds units here (ComputerRpc.ciLease).
// - An overflow job's cloud runner is ended and metered (OverflowLauncher.finish) when GitHub says the job
//   completed, when the job ran elsewhere and no waiting job takes its runner, or when the reaper
//   ends it; a finish that fails is retried on the next tick. Until then the job reserves its
//   projected cost against the cap (overflowReserveUsd).

import type { CiAnswer, CiAsk, CiReadiness } from "../computer/contract.js";
import type { CiJobEvent, CiJobOutcome } from "./contract.js";
import type { CiGitHub } from "./github-runners.js";
import { type OverflowLauncher, overflowReserveUsd } from "./overflow.js";
import { type ComputerView, type Eligibility, type FailCode, SIZE_UNITS, WAIT_MS, dashboardCode, failMessage, rejectText, route } from "./route.js";
import type { CiJob, CiJobStore } from "./store.js";

/** An assigned runner, or an overflow job's cloud runner, that no job started on within this is taken back. */
export const ASSIGN_TIMEOUT_MS = 15 * 60_000;
/** GitHub's longest job on a self-hosted runner we allow (the default `timeout-minutes`, 360) and some. */
export const RUN_TIMEOUT_MS = 6 * 60 * 60_000 + 15 * 60_000;
/** A reject runner's job that GitHub never reports completed. */
export const REJECT_TIMEOUT_MS = 30 * 60_000;
/** How often waiting jobs are routed again, and the computer's busy lease. */
export const RETRY_MS = 15_000;
export const LEASE_MS = 15 * 60_000;
export const IDLE_TICK_MS = 5 * 60_000;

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
  /** Test seam: a runner's name. */
  runnerName?(jobId: number): string;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sameLabels = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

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

  private async started(e: CiJobEvent, now: number): Promise<CiJobOutcome> {
    const job = this.store.get(e.jobId);
    if (!job) return { outcome: "ignored" };
    const holder = e.runnerId !== undefined ? this.store.byRunner(e.runnerId) : null;
    if (holder?.jobId === job.jobId) {
      if (job.state === "assigned") this.store.update(job.jobId, { state: "running", startedAt: now, ranOn: "computer", runnerName: e.runnerName ?? job.runnerName });
      // An overflow job is started from its JIT runner's first job, not its launch: the reaper takes back one never started.
      else if (job.state === "overflow" && job.startedAt === null) this.store.update(job.jobId, { startedAt: now });
      return { outcome: "taken", state: this.store.get(job.jobId)?.state };
    }
    if (!holder) {
      // Not one of ours: whatever this job was waiting for or held is free.
      await this.release(job, now, "ran on another runner");
      return { outcome: "taken", state: "done" };
    }
    // GitHub gave our runner to another job: the starter takes it (and, on overflow, its cloud runner);
    // the job it was minted for takes the starter's.
    const theirs = { runnerId: job.runnerId, runnerName: job.runnerName, units: job.units, size: job.size, state: job.state, reason: job.reason, overflowRef: job.overflowRef, assignedAt: job.assignedAt };
    this.store.update(holder.jobId, { runnerId: null });
    if (holder.state === "rejecting") {
      this.store.update(job.jobId, { state: "rejecting", runnerId: holder.runnerId, runnerName: e.runnerName ?? holder.runnerName, reason: holder.reason, startedAt: now, overflowRef: null });
    } else if (holder.state === "overflow") {
      this.store.update(job.jobId, {
        state: "overflow",
        ranOn: "overflow",
        runnerId: holder.runnerId,
        runnerName: e.runnerName ?? holder.runnerName,
        overflowRef: holder.overflowRef,
        units: holder.units,
        size: holder.size,
        reason: null,
        assignedAt: holder.assignedAt,
        startedAt: now,
      });
    } else {
      this.store.update(job.jobId, { state: "running", ranOn: "computer", runnerId: holder.runnerId, runnerName: e.runnerName ?? holder.runnerName, units: holder.units, size: holder.size, startedAt: now, overflowRef: null });
    }
    // Only a runner that exists is handed on: a starter `assigned` with no runner (oc-ci said `duplicate`, before that
    // answer was a refusal) has none, and a holder given nothing would wait 15 minutes for the reaper.
    if ((theirs.state === "assigned" && theirs.runnerId !== null) || theirs.state === "overflow" || (theirs.state === "rejecting" && theirs.runnerId !== null)) {
      this.store.update(holder.jobId, {
        state: theirs.state,
        runnerId: theirs.runnerId,
        runnerName: theirs.runnerName,
        units: theirs.units,
        size: theirs.size,
        reason: theirs.reason,
        overflowRef: theirs.overflowRef,
        ranOn: theirs.state === "overflow" ? "overflow" : null,
        // The runner's age goes with it: one that has not started a job in 15 minutes is taken back on time.
        assignedAt: theirs.assignedAt,
        // No job has started on the runner it takes: a start of its own (an older launch's) would keep the reaper off it.
        startedAt: null,
      });
    } else {
      // The cloud runner it launched went with its runner: a launch of its own later is a new one.
      const gaveAway = holder.state === "overflow" ? { overflowAttempt: holder.overflowAttempt + 1 } : {};
      this.store.update(holder.jobId, { state: "queued", runnerName: null, assignedAt: null, startedAt: null, ranOn: null, overflowRef: null, units: SIZE_UNITS[holder.size], reason: null, ...gaveAway });
    }
    this.d.log("info", "ci.runner_swapped", { accountId: this.d.accountId, jobId: job.jobId, mintedFor: holder.jobId, runnerId: e.runnerId });
    return { outcome: "taken", state: this.store.get(job.jobId)?.state };
  }

  private async completed(e: CiJobEvent, now: number): Promise<CiJobOutcome> {
    const job = this.store.get(e.jobId);
    if (!job) return { outcome: "ignored" };
    if (job.state === "done") return { outcome: "duplicate", state: "done" };
    if (e.conclusion !== undefined) this.store.update(job.jobId, { conclusion: e.conclusion });
    const ranOurs = e.runnerId !== undefined && job.runnerId === e.runnerId;
    if (ranOurs && job.org) {
      // A JIT runner removes itself after its job; this is for the one that did not.
      await this.d.github.deleteRunner({ org: job.org, installationId: job.installationId, runnerId: job.runnerId! }).catch((error) =>
        this.d.log("warn", "ci.runner_delete_failed", { jobId: job.jobId, message: errText(error) }),
      );
      this.store.update(job.jobId, { state: "done", endedAt: now });
      await this.endOverflow(job);
    } else {
      // Cancelled while waiting, or ran elsewhere: a runner it held but did not use goes to another job, or away.
      await this.release(job, now, job.state === "failed" ? job.reason : "completed elsewhere");
    }
    return { outcome: "taken", state: "done" };
  }

  /**
   * The job is done; a runner it holds unused (on the computer, or on its cloud runner) is handed
   * to a waiting job with its labels, or deleted, and a cloud runner no job takes is ended.
   */
  private async release(job: CiJob, now: number, reason: string | null): Promise<void> {
    const runnerId = job.runnerId;
    const unused = runnerId !== null && (job.state === "assigned" || job.state === "rejecting" || job.state === "overflow");
    this.store.update(job.jobId, { state: "done", endedAt: now, runnerId: null, ...(reason ? { reason } : {}) });
    if (job.state === "assigned" || (job.state === "overflow" && runnerId !== null && job.overflowRef !== null)) {
      const heir = this.store.inState("queued").find((q) => q.privateRepository && sameLabels(q.labels, job.labels));
      if (heir && runnerId !== null) {
        if (job.state === "assigned") {
          this.store.update(heir.jobId, { state: "assigned", runnerId, runnerName: job.runnerName, units: job.units, size: job.size, assignedAt: now, reason: null });
        } else {
          // The cloud runner and its JIT runner go to the heir, which is metered for it; this job never ran there.
          this.store.update(job.jobId, { overflowRef: null, ranOn: null, startedAt: null });
          this.store.update(heir.jobId, {
            state: "overflow",
            ranOn: "overflow",
            runnerId,
            runnerName: job.runnerName,
            overflowRef: job.overflowRef,
            units: job.units,
            size: job.size,
            assignedAt: job.assignedAt ?? now,
            startedAt: null,
            reason: null,
          });
        }
        return;
      }
    }
    if (unused) await this.dropRunner(job, runnerId);
    await this.endOverflow(job);
  }

  /** Ends and meters the job's cloud runner; kept for the next tick when overflow could not. */
  private async endOverflow(job: Pick<CiJob, "jobId" | "size" | "overflowRef">): Promise<void> {
    const ref = job.overflowRef;
    if (!ref) return;
    try {
      await this.d.overflow.finish?.({ accountId: this.d.accountId, jobId: job.jobId, size: job.size, ref });
      // A swap may have moved the cloud runner to another job meanwhile; only this ref is cleared.
      if (this.store.get(job.jobId)?.overflowRef === ref) this.store.update(job.jobId, { overflowRef: null });
    } catch (error) {
      this.d.log("warn", "ci.overflow_finish_failed", { accountId: this.d.accountId, jobId: job.jobId, message: errText(error) });
    }
  }

  /** What the organization's overflow jobs not yet metered may cost: each at least RESERVE_MINUTES of its size. */
  overflowReservedUsd(now: number): number {
    const total = this.store.withOverflow().reduce((sum, j) => sum + overflowReserveUsd(j.size, (j.endedAt ?? now) - (j.startedAt ?? j.assignedAt ?? now)), 0);
    return Math.round(total * 1e6) / 1e6;
  }

  private async dropRunner(job: Pick<CiJob, "org" | "installationId" | "jobId">, runnerId: number): Promise<boolean> {
    if (!job.org) return false;
    try {
      await this.d.github.deleteRunner({ org: job.org, installationId: job.installationId, runnerId });
      return true;
    } catch (error) {
      this.d.log("warn", "ci.runner_delete_failed", { jobId: job.jobId, runnerId, message: errText(error) });
      return false;
    }
  }

  /** Route the waiting jobs; one pass at a time, and one more when asked during it. */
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

  private async pass(): Promise<void> {
    const waiting = this.store.inState("queued");
    if (!waiting.length) return;
    let eligibility: Eligibility;
    let capUsd = 0;
    try {
      ({ eligibility, overflowCapUsd: capUsd } = await this.d.eligibility());
    } catch (error) {
      this.d.log("warn", "ci.eligibility_failed", { accountId: this.d.accountId, message: errText(error) });
      eligibility = { kind: "unknown" };
    }
    let computer: ComputerView = { state: "waking" };
    if (eligibility.kind === "eligible") computer = await this.d.computer.ciPrepare(true).catch((error): ComputerView => ({ state: "unavailable", reason: errText(error) }));
    let hostFull = false;
    // A size the computer's golden does not serve (`unsupported-size`): only that size's jobs look elsewhere.
    const unsupported = new Map<string, string>();
    for (const job of waiting) {
      const current = this.store.get(job.jobId);
      if (current?.state !== "queued") continue;
      let sizeRefusal = unsupported.get(job.size);
      let jobRefusal: string | undefined;
      let overflowRefused: string | undefined;
      let overflowCode: string | undefined;
      for (let step = 0; step < 3; step++) {
        const now = this.d.now();
        const refusal = sizeRefusal ?? jobRefusal;
        const view: ComputerView = refusal !== undefined ? { state: "unavailable", reason: refusal } : computer;
        const r = route({ eligibility, computer: view, units: job.units, usedUnits: this.store.usedUnits(), hostFull, overflowRefused, now, deadline: job.deadline });
        if (r.action === "wait") {
          if (job.reason !== r.why) this.store.update(job.jobId, { reason: r.why });
          break;
        }
        if (r.action === "fail") {
          // The dashboard's reason for a job that found no slot: overflow off, or why overflow did not take it.
          const failCode = r.code === "no_slot" && eligibility.kind === "eligible" ? (eligibility.overflow ? (overflowCode ?? "overflow_unavailable") : "overflow_off") : undefined;
          await this.fail(job, r.code, r.detail, view, failCode);
          break;
        }
        if (r.action === "overflow") {
          const launched = job.org
            ? await this.d.overflow.launch({
                accountId: this.d.accountId,
                org: job.org,
                installationId: job.installationId,
                jobId: job.jobId,
                size: job.size,
                labels: job.labels,
                capUsd,
                reservedUsd: this.overflowReservedUsd(now),
                ...(job.overflowAttempt ? { attempt: job.overflowAttempt } : {}),
              })
            : { outcome: "unavailable" as const, reason: "no organization" };
          if (launched.outcome === "launched") {
            this.store.update(job.jobId, {
              state: "overflow",
              ranOn: "overflow",
              reason: null,
              assignedAt: now,
              startedAt: null,
              overflowRef: launched.ref,
              runnerId: launched.runnerId ?? null,
              runnerName: launched.runnerName ?? null,
            });
            this.d.log("info", "ci.job_overflowed", { accountId: this.d.accountId, jobId: job.jobId });
            break;
          }
          overflowRefused = launched.reason;
          overflowCode = launched.code;
          continue;
        }
        const placed = await this.assign(job, now);
        if (placed === "assigned") break;
        if (placed === "full") hostFull = true;
        else if (placed.unsupportedSize) unsupported.set(job.size, (sizeRefusal = placed.reason));
        else if (placed.jobOnly) jobRefusal = placed.reason;
        else computer = { state: "unavailable", reason: placed.reason };
      }
    }
  }

  /** Mint a runner for the job and hand it to the computer. */
  private async assign(job: CiJob, now: number): Promise<"assigned" | "full" | { reason: string; unsupportedSize?: true; jobOnly?: true }> {
    // Public repositories fail on `queued` and never wait; this keeps it so should one ever be queued.
    if (!job.privateRepository) return { reason: "a public repository never gets a runner" };
    let runner: { runnerId: number; name: string; encodedJitConfig: string };
    try {
      runner = await this.d.github.jitRunner({ org: job.org!, installationId: job.installationId, name: this.runnerName(job.jobId), labels: job.labels });
    } catch (error) {
      this.d.log("warn", "ci.jit_failed", { accountId: this.d.accountId, jobId: job.jobId, message: errText(error) });
      return { reason: `GitHub refused a runner (${errText(error)})` };
    }
    const answer = await this.d.computer.ciAsk({ t: "ci-assign", jobId: String(job.jobId), size: job.size, jitConfig: runner.encodedJitConfig });
    if (answer.ok) {
      this.store.update(job.jobId, { state: "assigned", runnerId: runner.runnerId, runnerName: runner.name, assignedAt: now, reason: null });
      this.d.log("info", "ci.job_assigned", { accountId: this.d.accountId, jobId: job.jobId, size: job.size, index: answer.index, usedUnits: this.store.usedUnits() });
      await this.lease();
      return "assigned";
    }
    await this.dropRunner(job, runner.runnerId);
    this.d.log("info", "ci.assign_refused", { accountId: this.d.accountId, jobId: job.jobId, code: answer.code, error: answer.error });
    if (answer.code === "full") return "full";
    const reason = answer.error ?? `the computer answered ${answer.code ?? "no"}`;
    // `duplicate`: oc-ci's clone for this job id is alive. It is the slot minted for this job, which another job took in a
    // runner swap and still runs (or a runner just taken back): no runner of it is this job's. Only this job looks elsewhere.
    if (answer.code === "duplicate") return { reason, jobOnly: true };
    return answer.code === "unsupported-size" ? { reason, unsupportedSize: true } : { reason };
  }

  /** Fail the job: a failing check run, and a reject runner where the computer can take one. */
  async fail(job: CiJob, code: FailCode, detail?: string, computer?: ComputerView, failCode?: string): Promise<void> {
    const now = this.d.now();
    const m = failMessage(code, this.d.appUrl, detail);
    this.store.update(job.jobId, { state: "failed", reason: `${m.title}. ${m.text}`, failCode: failCode ?? dashboardCode(code), endedAt: now, runnerId: null });
    this.d.log("info", "ci.job_failed", { accountId: this.d.accountId, jobId: job.jobId, code, ...(detail ? { detail } : {}) });
    await this.d.github.failCheck({ installationId: job.installationId, repository: job.repository, headSha: job.headSha }, m);
    // A personal account or a public repository has no runner of ours to take it; nor does a computer that is not up,
    // or one whose oc-ci is off (not Max, CI off: the marker removed it). There the check run alone says why.
    if (!job.org || !job.privateRepository || code === "not_max" || code === "ci_disabled") return;
    const ready = computer?.state === "ready" ? computer : await this.d.computer.ciPrepare(false).catch(() => null);
    if (ready?.state !== "ready") return;
    let runner: { runnerId: number; name: string; encodedJitConfig: string };
    try {
      runner = await this.d.github.jitRunner({ org: job.org, installationId: job.installationId, name: this.runnerName(job.jobId), labels: job.labels });
    } catch (error) {
      this.d.log("warn", "ci.reject_jit_failed", { jobId: job.jobId, message: errText(error) });
      return;
    }
    const answer = await this.d.computer.ciAsk({ t: "ci-assign", jobId: String(job.jobId), size: job.size, jitConfig: runner.encodedJitConfig, reject: rejectText(m) });
    if (answer.ok) {
      this.store.update(job.jobId, { state: "rejecting", runnerId: runner.runnerId, runnerName: runner.name, assignedAt: now });
      return;
    }
    await this.dropRunner(job, runner.runnerId);
    this.d.log("warn", "ci.reject_refused", { jobId: job.jobId, code: answer.code, error: answer.error });
  }

  /**
   * The alarm: take back runners no job started on, end jobs past every timeout, route the waiting
   * ones, keep the computer's lease. Returns when to run again (null: nothing to watch).
   */
  async tick(): Promise<number | null> {
    const now = this.d.now();
    for (const job of this.store.inState("assigned")) {
      // No runner (rows from before `duplicate` was a refusal, or handed on in a swap): nothing can start it; route it again now.
      if (job.runnerId === null) {
        this.store.update(job.jobId, { state: "queued", runnerName: null, assignedAt: null, reason: "it held no runner" });
        this.d.log("warn", "ci.assign_timed_out", { accountId: this.d.accountId, jobId: job.jobId, runnerless: true });
        continue;
      }
      if (job.assignedAt === null || now - job.assignedAt < ASSIGN_TIMEOUT_MS) continue;
      // Deleting a busy runner fails: then a job did start on it, and its webhook was lost; keep it.
      if (job.runnerId !== null && !(await this.dropRunner(job, job.runnerId))) continue;
      this.store.update(job.jobId, { state: "queued", runnerId: null, runnerName: null, assignedAt: null, reason: "its runner never started" });
      this.d.log("warn", "ci.assign_timed_out", { accountId: this.d.accountId, jobId: job.jobId });
    }
    for (const job of this.store.inState("running")) {
      if (now - (job.startedAt ?? job.assignedAt ?? job.queuedAt) < RUN_TIMEOUT_MS) continue;
      if (job.runnerId !== null) await this.dropRunner(job, job.runnerId);
      this.store.update(job.jobId, { state: "done", endedAt: now, reason: "timed out" });
      this.d.log("warn", "ci.run_timed_out", { accountId: this.d.accountId, jobId: job.jobId });
    }
    for (const job of this.store.inState("rejecting")) {
      if (now - (job.assignedAt ?? job.queuedAt) >= REJECT_TIMEOUT_MS) this.store.update(job.jobId, { state: "done", endedAt: now });
    }
    for (const job of this.store.inState("overflow")) {
      if (now - (job.startedAt ?? job.assignedAt ?? job.queuedAt) >= RUN_TIMEOUT_MS) {
        if (job.runnerId !== null) await this.dropRunner(job, job.runnerId);
        this.store.update(job.jobId, { state: "done", endedAt: now, reason: "timed out", runnerId: null });
        this.d.log("warn", "ci.overflow_timed_out", { accountId: this.d.accountId, jobId: job.jobId });
        continue;
      }
      // A cloud runner no job started on (one a swap handed on may be gone already): removed, ended, and the job
      // routed again with a launch of its own. Its finish comes first, so the ref is never lost to a new launch.
      if (job.startedAt !== null || now - (job.assignedAt ?? job.queuedAt) < ASSIGN_TIMEOUT_MS) continue;
      if (job.runnerId !== null) {
        if (!(await this.dropRunner(job, job.runnerId))) continue;
        this.store.update(job.jobId, { runnerId: null });
      }
      await this.endOverflow(job);
      if (this.store.get(job.jobId)?.overflowRef !== null) continue;
      this.store.update(job.jobId, {
        state: "queued",
        runnerName: null,
        assignedAt: null,
        ranOn: null,
        units: SIZE_UNITS[job.size],
        reason: "its overflow runner never started",
        overflowAttempt: job.overflowAttempt + 1,
      });
      this.d.log("warn", "ci.overflow_start_timed_out", { accountId: this.d.accountId, jobId: job.jobId });
    }
    // Ended overflow jobs whose cloud runner is not yet ended and metered (the reaper's, and finishes that failed).
    for (const job of this.store.withOverflow()) {
      if (job.state !== "overflow") await this.endOverflow(job);
    }
    await this.pump();
    await this.lease();
    this.store.purge(now);
    const waiting = this.store.inState("queued");
    if (waiting.length) return Math.min(now + RETRY_MS, ...waiting.map((j) => j.deadline));
    return this.store.inState("assigned", "running", "rejecting", "overflow").length || this.store.withOverflow().length ? now + IDLE_TICK_MS : null;
  }

  /** The computer is busy while units are held here; told once when they are all free. */
  private async lease(): Promise<void> {
    const busy = this.store.usedUnits() > 0;
    const was = this.store.setting("leased") === "1";
    if (!busy && !was) return;
    await this.d.computer
      .ciLease(busy ? this.d.now() + LEASE_MS : 0)
      .then(() => this.store.put("leased", busy ? "1" : "0"))
      .catch((error) => this.d.log("warn", "ci.lease_failed", { accountId: this.d.accountId, message: errText(error) }));
  }

  private runnerName(jobId: number): string {
    return this.d.runnerName?.(jobId) ?? `opencomputer-${String(jobId)}-${crypto.randomUUID().slice(0, 8)}`;
  }
}
