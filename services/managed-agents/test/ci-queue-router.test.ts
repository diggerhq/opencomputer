// The CI queue's router (src/actors/ci-queue/router.ts) over a real SQLite store, with GitHub, the
// computer, overflow and the clock faked: idempotency, runners counted against waiting jobs (GitHub
// gives any idle runner to any queued job), the wait and its deadline, the fail path and reject
// runners, removal of runners that never came up or that no job needs, overflow's metering, lost
// webhooks, and the migration from rows that bound runners to jobs.

import { describe, expect, it, vi } from "vitest";

import type { CiAnswer, CiAsk, CiReadiness } from "../src/actors/computer/contract.js";
import type { CiJobEvent } from "../src/actors/ci-queue/contract.js";
import { unavailableOverflow, type OverflowFinish, type OverflowJob, type OverflowLauncher } from "../src/actors/ci-queue/overflow.js";
import { ciQueueOverflow } from "../src/actors/ci-queue/overflow-wiring.js";
import { CloudRunnerOverflow } from "../src/ci-overflow/launcher.js";
import { type Eligibility, WAIT_MS } from "../src/actors/ci-queue/route.js";
import { CHECK_AFTER_MS, CiRouter, LEASE_MS, OVERFLOW_LAUNCHES, RETRY_MS, RUN_TIMEOUT_MS, RUNNER_START_MS, TICK_MS, WARMUP_FREE_MS } from "../src/actors/ci-queue/router.js";
import { CiJobStore } from "../src/actors/ci-queue/store.js";
import type { GitHubWorkflowJob } from "../src/edge/github.js";
import { sqlStorage } from "./fixtures/computer-sql.js";

const T0 = 1_700_000_000_000;

function launcher() {
  let n = 0;
  const launches: OverflowJob[] = [];
  const finishes: OverflowFinish[] = [];
  const ctl = { finishFails: false, refuse: null as null | { outcome: "refused" | "unavailable"; reason: string; code?: string }, during: undefined as undefined | ((job: OverflowJob) => Promise<void>) };
  const overflow: OverflowLauncher = {
    launch: vi.fn(async (job: OverflowJob) => {
      launches.push(job);
      if (ctl.refuse) return ctl.refuse;
      n++;
      await ctl.during?.(job);
      return { outcome: "launched" as const, ref: `us-east-1/vm-${String(n)}/${String(T0)}`, runnerId: 500 + n, runnerName: job.name };
    }),
    finish: vi.fn(async (done: OverflowFinish) => {
      if (ctl.finishFails) throw new Error("usage endpoint returned 502");
      finishes.push(done);
    }),
  };
  return { overflow, launches, finishes, ctl };
}

function harness(opts: { eligibility?: Eligibility; overflow?: OverflowLauncher; store?: CiJobStore; onComputers?: boolean } = {}) {
  const clock = { now: T0 };
  let nextRunner = 100;
  const names = { computer: 0, overflow: 0 };
  const store = opts.store ?? new CiJobStore(sqlStorage());
  const jobs = new Map<number, GitHubWorkflowJob | null>();
  const github = {
    jitRunner: vi.fn(async (r: { name: string }) => ({ runnerId: nextRunner++, name: r.name, encodedJitConfig: "jit-secret" })),
    deleteRunner: vi.fn(async (_r: { runnerId: number }) => undefined),
    failCheck: vi.fn(async () => true),
    job: vi.fn(async (r: { jobId: number }) => (jobs.has(r.jobId) ? jobs.get(r.jobId)! : { status: "queued", conclusion: null, runnerId: null, runnerName: null })),
  };
  const state: { readiness: CiReadiness; answer: (req: CiAsk) => CiAnswer } = {
    readiness: { state: "ready" },
    answer: () => ({ ok: true, index: 1 }),
  };
  const computer = {
    ciPrepare: vi.fn(async (_wake: boolean) => state.readiness),
    ciAsk: vi.fn(async (req: CiAsk) => state.answer(req)),
    ciLease: vi.fn(async (_until: number) => undefined),
  };
  const ctl = { eligibility: opts.eligibility ?? ({ kind: "eligible", overflow: false } as Eligibility), throws: false };
  const router = new CiRouter({
    store,
    accountId: "org_1",
    github,
    computer,
    eligibility: async () => {
      if (ctl.throws) throw new Error("billing down");
      return { eligibility: ctl.eligibility, overflowCapUsd: 50 };
    },
    overflow: opts.overflow ?? unavailableOverflow,
    appUrl: "https://app.test",
    now: () => clock.now,
    log: () => undefined,
    ...(opts.onComputers !== undefined ? { onComputers: opts.onComputers } : {}),
    runnerName: (location) => (location === "computer" ? `oc-c${String(++names.computer)}` : `oc-o${String(++names.overflow)}`),
  });
  let delivery = 0;
  const event = (action: CiJobEvent["action"], jobId: number, extra: Partial<CiJobEvent> = {}) =>
    router.event({
      action,
      deliveryId: `d${String(++delivery)}`,
      jobId,
      runId: 9,
      installationId: "ghi_1",
      githubInstallationId: 42,
      org: "acme",
      repository: "acme/app",
      privateRepository: true,
      headSha: "a".repeat(40),
      labels: ["opencomputer"],
      size: "2x8",
      ...extra,
    });
  const runner = (name: string) => store.runnerNamed(name);
  const live = () => store.runnersIn("starting", "pending", "busy").map((r) => r.name);
  const asks = () => computer.ciAsk.mock.calls.map((c) => c[0]).filter((r): r is Extract<CiAsk, { t: "ci-assign" }> => r.t === "ci-assign");
  return { clock, store, github, jobs, computer, state, ctl, router, event, runner, live, asks };
}

const full = (req: CiAsk): CiAnswer => (req.t === "ci-assign" && !req.reject ? { ok: false, code: "full" } : { ok: true });

describe("CI router", () => {
  it("adds a computer runner for a queued job, keyed in oc-ci by the runner's name, and leases the computer busy", async () => {
    const h = harness();
    expect(await h.event("queued", 1)).toEqual({ outcome: "taken", state: "queued" });
    await h.router.pump();
    // No binding: the job waits on GitHub, and a runner with its labels is idle for it.
    expect(h.store.get(1)).toMatchObject({ state: "queued", runnerId: null });
    expect(h.runner("oc-c1")).toMatchObject({ state: "pending", location: "computer", githubId: 100, units: 1, slotKey: "oc-c1", jobId: null });
    expect(h.computer.ciPrepare).toHaveBeenCalledWith(true);
    expect(h.computer.ciAsk).toHaveBeenCalledWith({ t: "ci-assign", jobId: "oc-c1", size: "2x8", jitConfig: "jit-secret" });
    expect(h.github.jitRunner).toHaveBeenCalledWith({ org: "acme", installationId: "ghi_1", name: "oc-c1", labels: ["opencomputer"] });
    expect(h.computer.ciLease).toHaveBeenLastCalledWith(T0 + LEASE_MS);
    expect(h.store.usedUnits()).toBe(1);
  });

  it("is idempotent: a redelivery and a second queued for the job change nothing, and a covered job gets no second runner", async () => {
    const h = harness();
    const e = { action: "queued" as const, deliveryId: "same", jobId: 1, runId: 9, installationId: "ghi_1", githubInstallationId: 42, org: "acme", repository: "acme/app", privateRepository: true, headSha: "a".repeat(40), labels: ["opencomputer"], size: "2x8" as const };
    expect((await h.router.event(e)).outcome).toBe("taken");
    expect((await h.router.event(e)).outcome).toBe("duplicate");
    await h.router.pump();
    expect(await h.event("queued", 1)).toEqual({ outcome: "duplicate", state: "queued" });
    await h.router.pump();
    await h.router.tick();
    expect(h.github.jitRunner).toHaveBeenCalledTimes(1);
  });

  it("runs, completes and deletes a runner that did not remove itself; the slot and the lease end", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    expect((await h.event("in_progress", 1, { runnerId: 100, runnerName: "oc-c1" })).state).toBe("running");
    expect(h.runner("oc-c1")).toMatchObject({ state: "busy", jobId: 1 });
    h.clock.now = T0 + 3 * 60_000;
    expect(await h.event("completed", 1, { runnerId: 100, runnerName: "oc-c1", conclusion: "success" })).toEqual({ outcome: "taken", state: "done" });
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ status: "succeeded", ranOn: "computer", minutes: 3, reason: null });
    expect(h.github.deleteRunner).toHaveBeenCalledWith({ org: "acme", installationId: "ghi_1", runnerId: 100 });
    expect(h.runner("oc-c1")?.state).toBe("gone");
    expect(await h.event("completed", 1, { runnerId: 100 })).toEqual({ outcome: "duplicate", state: "done" });
    expect(await h.router.tick()).toBeNull();
    expect(h.computer.ciLease).toHaveBeenLastCalledWith(0);
  });

  it("counts units: an 8x32 runner takes 4, and the host's full stops a burst; the refused runner is deleted", async () => {
    const h = harness();
    await h.event("queued", 1, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 2, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 3);
    h.state.answer = (req) => (req.t === "ci-assign" && req.jobId === "oc-c2" ? { ok: false, code: "full", error: "no memory" } : { ok: true });
    await h.router.pump();
    expect(h.runner("oc-c1")).toMatchObject({ state: "pending", units: 4 });
    expect(h.runner("oc-c2")?.state).toBe("gone");
    // After `full`, nothing else is tried on the host in that pass.
    expect(h.asks()).toHaveLength(2);
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 101 }));
    expect(h.store.usedUnits()).toBe(4);
    expect(h.store.get(2)).toMatchObject({ state: "queued", reason: "every slot is taken" });
  });

  it("units never pass the burst ceiling: 8 units placed, the rest wait", async () => {
    const h = harness();
    for (let j = 1; j <= 3; j++) await h.event("queued", j, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.router.pump();
    expect(h.store.usedUnits()).toBe(8);
    expect(h.asks()).toHaveLength(2);
    expect(h.store.get(3)?.reason).toBe("every slot is taken");
  });

  it("waits for a slot, then fails at 10 minutes with a check run and a reject runner", async () => {
    const h = harness();
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "queued", reason: "every slot is taken" });
    // Still waiting at 5 minutes: the wait is WAIT_MS (10 minutes).
    h.clock.now = T0 + 5 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)?.state).toBe("queued");
    expect(h.github.failCheck).not.toHaveBeenCalled();
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.github.failCheck).toHaveBeenCalledWith(
      { installationId: "ghi_1", repository: "acme/app", headSha: "a".repeat(40) },
      expect.objectContaining({ title: "No OpenComputer CI slot was free for 10 minutes", link: "https://app.test/ci#overflow" }),
    );
    const reject = h.asks().find((r) => r.reject);
    expect(reject).toMatchObject({ t: "ci-assign", size: "2x8" });
    expect(reject!.reject).toContain("https://app.test/ci#overflow");
    expect(h.runner(reject!.jobId)).toMatchObject({ kind: "reject", rejectFor: 1, units: 0, state: "pending" });
    expect(h.store.get(1)).toMatchObject({ state: "rejecting", failCode: "overflow_off" });
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ id: "1", status: "failed", reason: "overflow_off", ranOn: null });
    // A reject holds no units; the job takes the reject runner, and GitHub says it failed.
    expect(h.store.usedUnits()).toBe(0);
    await h.event("in_progress", 1, { runnerName: reject!.jobId });
    await h.event("completed", 1, { runnerName: reject!.jobId, conclusion: "failure" });
    expect(h.store.get(1)).toMatchObject({ state: "done", failCode: "overflow_off" });
    expect(h.live()).toEqual([]);
  });

  it("a failed job gets its reject runner once no job of its pool waits; a queued job that takes one fails with its reason", async () => {
    const h = harness();
    h.state.answer = full;
    await h.event("queued", 1);
    h.clock.now = T0 + 9 * 60_000;
    await h.event("queued", 2);
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    // Job 2 waits in the pool: a reject runner now could be given to it.
    expect(h.store.get(1)).toMatchObject({ state: "rejecting", failCode: "overflow_off" });
    expect(h.asks().filter((r) => r.reject)).toHaveLength(0);
    h.clock.now = T0 + 19 * 60_000;
    await h.router.tick();
    expect(h.store.get(2)).toMatchObject({ state: "rejecting" });
    expect(h.asks().filter((r) => r.reject)).toHaveLength(2);
    // A job queued meanwhile takes one anyway: it fails with the reason the runner carries, and the failed job gets another.
    await h.event("queued", 3);
    const reject = h.asks().find((r) => r.reject)!.jobId;
    await h.event("in_progress", 3, { runnerName: reject });
    expect(h.store.get(3)).toMatchObject({ state: "rejecting", failCode: "overflow_off", runnerName: reject });
    await h.router.pump();
    expect(h.asks().filter((r) => r.reject)).toHaveLength(3);
  });

  it("not Max fails at once with the check run alone (oc-ci is off there)", async () => {
    const h = harness({ eligibility: { kind: "ineligible", code: "not_max" } });
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "failed", failCode: "plan_required" });
    expect(h.github.failCheck).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ link: "https://app.test/billing" }));
    expect(h.computer.ciAsk).not.toHaveBeenCalled();
    expect(h.github.jitRunner).not.toHaveBeenCalled();
  });

  it("CI off fails at once with the check run alone", async () => {
    const h = harness({ eligibility: { kind: "ineligible", code: "ci_disabled" } });
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "failed", failCode: "ci_disabled" });
    expect(h.github.jitRunner).not.toHaveBeenCalled();
  });

  it("a public repository and a personal account fail on the webhook, with no runner", async () => {
    const h = harness();
    expect((await h.event("queued", 1, { privateRepository: false })).state).toBe("failed");
    expect((await h.event("queued", 2, { org: null })).state).toBe("failed");
    await h.router.pump();
    expect(h.github.failCheck).toHaveBeenCalledTimes(2);
    expect(h.github.jitRunner).not.toHaveBeenCalled();
  });

  it("a waking computer: the wake counts against the wait; a computer still down gets no reject", async () => {
    const h = harness();
    h.state.readiness = { state: "waking" };
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "queued", reason: "the computer is waking" });
    h.clock.now = T0 + 10 * 60_000 - 1;
    await h.router.tick();
    expect(h.store.get(1)?.state).toBe("queued");
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)?.state).toBe("failed");
    expect(h.computer.ciAsk).not.toHaveBeenCalled();
  });

  it("billing that throws is an unknown plan: the job waits, then fails plan_unknown", async () => {
    const h = harness();
    h.ctl.throws = true;
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "queued", reason: "confirming the plan" });
    h.ctl.throws = false;
    await h.router.pump();
    expect(h.live()).toEqual(["oc-c1"]);
    const h2 = harness();
    h2.ctl.throws = true;
    await h2.event("queued", 1);
    h2.clock.now = T0 + 10 * 60_000;
    await h2.router.tick();
    expect(h2.store.get(1)).toMatchObject({ failCode: "plan_unknown" });
  });

  it("a size the golden does not serve sends only that size elsewhere: the 2x8 jobs behind it still get the computer", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = (req) =>
      req.t === "ci-assign" && req.size !== "2x8" ? { ok: false, code: "unsupported-size", error: "golden serves 2x8" } : { ok: true, index: 1 };
    await h.event("queued", 1, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 2);
    await h.event("queued", 3, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 4);
    await h.router.pump();
    expect(o.launches.map((j) => j.size)).toEqual(["8x32", "8x32"]);
    expect(h.store.runnersIn("pending").filter((r) => r.location === "computer").map((r) => r.size)).toEqual(["2x8", "2x8"]);
    // The second 8x32 is not offered to the computer again in the pass.
    expect(h.asks().filter((r) => r.size === "8x32")).toHaveLength(1);
  });

  it("GitHub gives any idle runner to any job with its labels: no swap, the counts still cover the rest", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    expect(h.live()).toEqual(["oc-c1", "oc-c2"]);
    // Job 2 starts on the runner "for" job 1: job 1 is still covered by the other.
    await h.event("in_progress", 2, { runnerId: 100, runnerName: "oc-c1" });
    expect(h.store.get(2)).toMatchObject({ state: "running", runnerName: "oc-c1", ranOn: "computer" });
    await h.router.pump();
    expect(h.github.jitRunner).toHaveBeenCalledTimes(2);
    await h.event("in_progress", 1, { runnerId: 101, runnerName: "oc-c2" });
    expect(h.store.get(1)).toMatchObject({ state: "running", runnerName: "oc-c2" });
    expect(h.store.usedUnits()).toBe(2);
  });

  it("a job cancelled while waiting leaves one runner too many: it is removed; the other job keeps its own", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    await h.event("completed", 1, { conclusion: "cancelled" });
    expect(h.store.get(1)).toMatchObject({ state: "done", reason: "completed elsewhere" });
    expect(h.router.wakeAt(h.clock.now)).toBe(h.clock.now);
    await h.router.pump();
    // The newest goes.
    expect(h.github.deleteRunner).toHaveBeenCalledTimes(1);
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 101 }));
    expect(h.live()).toEqual(["oc-c1"]);
    expect(h.store.recent(h.clock.now).find((j) => j.id === "1")).toMatchObject({ status: "cancelled" });
  });

  it("a runner that never comes online is removed after RUNNER_START_MS and another placed", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.clock.now = T0 + RUNNER_START_MS - 1;
    await h.router.tick();
    expect(h.live()).toEqual(["oc-c1"]);
    h.clock.now = T0 + RUNNER_START_MS;
    await h.router.tick();
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 100 }));
    expect(h.live()).toEqual(["oc-c2"]);
    expect(h.store.get(1)?.state).toBe("queued");
  });

  it("dead runners do not keep a job forever: past its deadline and RUNNER_START_MS with none up, it fails", async () => {
    const h = harness();
    await h.event("queued", 1);
    for (let t = 0; t <= 16 * 60_000; t += 60_000) {
      h.clock.now = T0 + t;
      await h.router.tick();
    }
    expect(h.store.get(1)).toMatchObject({ failCode: "overflow_off" });
    expect(h.store.get(1)?.reason).toContain("No runner came online for it");
    expect(h.store.runnersIn("pending", "starting").filter((r) => r.kind === "job")).toEqual([]);
  });

  it("a job past its deadline and RUNNER_START_MS fails even while a runner placed for a younger job is up for its pool", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.clock.now = T0 + 14 * 60_000;
    await h.event("queued", 2);
    await h.router.pump();
    h.clock.now = T0 + WAIT_MS + RUNNER_START_MS;
    // oc-c1 has not come up in its time and goes; oc-c2 (for job 2) is younger and would cover job 1, the oldest.
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ failCode: "overflow_off" });
    expect(h.store.get(2)?.state).toBe("queued");
    expect(h.live()).toContain("oc-c2");
  });

  it("a refused runner GitHub will not delete is kept, holding no units, and deleted on a later tick", async () => {
    const h = harness();
    h.state.answer = full;
    h.github.deleteRunner.mockRejectedValueOnce(new Error("GitHub 502"));
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.runner("oc-c1")).toMatchObject({ state: "busy", units: 0 });
    expect(h.store.usedUnits()).toBe(0);
    h.clock.now = T0 + 5 * 60_000;
    await h.router.tick();
    expect(h.runner("oc-c1")?.state).toBe("gone");
  });

  it("a runner past the run timeout that GitHub will not delete keeps its units until GitHub does", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    await h.event("in_progress", 1, { runnerId: 100, runnerName: "oc-c1" });
    h.jobs.set(1, { status: "in_progress", conclusion: null, runnerId: 100, runnerName: "oc-c1" });
    h.github.deleteRunner.mockRejectedValueOnce(new Error("runner is busy"));
    h.clock.now = T0 + RUN_TIMEOUT_MS;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "done", reason: "timed out" });
    expect(h.runner("oc-c1")?.state).toBe("busy");
    expect(h.store.usedUnits()).toBe(1);
    h.clock.now += TICK_MS;
    await h.router.tick();
    expect(h.runner("oc-c1")?.state).toBe("gone");
    expect(h.store.usedUnits()).toBe(0);
  });

  it("a runner GitHub will not delete (a job took it) is kept busy; its in_progress names the job", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.github.deleteRunner.mockRejectedValueOnce(new Error("runner is busy"));
    h.clock.now = T0 + RUNNER_START_MS;
    await h.router.tick();
    expect(h.runner("oc-c1")).toMatchObject({ state: "busy", jobId: null });
    await h.event("in_progress", 1, { runnerId: 100, runnerName: "oc-c1" });
    expect(h.runner("oc-c1")).toMatchObject({ state: "busy", jobId: 1 });
    expect(h.store.get(1)?.state).toBe("running");
  });

  it("a busy runner whose job we do not follow is asked about until GitHub deletes it", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    // A job we never saw queued started on it.
    await h.event("in_progress", 77, { runnerId: 100, runnerName: "oc-c1" });
    expect(h.runner("oc-c1")).toMatchObject({ state: "busy", jobId: 77 });
    h.github.deleteRunner.mockRejectedValueOnce(new Error("runner is busy"));
    h.clock.now = T0 + 5 * 60_000;
    await h.router.tick();
    expect(h.runner("oc-c1")?.state).toBe("busy");
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.runner("oc-c1")?.state).toBe("gone");
  });

  it("a running job past the run timeout ends and frees its units", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    await h.event("in_progress", 1, { runnerId: 100, runnerName: "oc-c1" });
    h.jobs.set(1, { status: "in_progress", conclusion: null, runnerId: 100, runnerName: "oc-c1" });
    h.clock.now = T0 + RUN_TIMEOUT_MS;
    expect(await h.router.tick()).toBeNull();
    expect(h.store.get(1)).toMatchObject({ state: "done", reason: "timed out" });
    expect(h.runner("oc-c1")?.state).toBe("gone");
    expect(h.store.usedUnits()).toBe(0);
  });

  it("the alarm comes back in 15 seconds while a job waits, sooner at its deadline, and each minute while a job runs", async () => {
    const h = harness();
    h.state.readiness = { state: "waking" };
    await h.event("queued", 1);
    expect(await h.router.tick()).toBe(T0 + 15_000);
    h.clock.now = T0 + 10 * 60_000 - 5_000;
    expect(await h.router.tick()).toBe(T0 + 10 * 60_000);
    const r = harness();
    await r.event("queued", 1);
    await r.router.pump();
    await r.event("in_progress", 1, { runnerName: "oc-c1" });
    expect(await r.router.tick()).toBe(T0 + TICK_MS);
  });

  it("lost webhooks: GitHub's job API starts a job whose in_progress never came, and ends one whose completed never came", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.jobs.set(1, { status: "in_progress", conclusion: null, runnerId: 100, runnerName: "oc-c1" });
    h.clock.now = T0 + CHECK_AFTER_MS;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "running", runnerName: "oc-c1" });
    expect(h.runner("oc-c1")).toMatchObject({ state: "busy", jobId: 1 });
    h.jobs.set(1, { status: "completed", conclusion: "success", runnerId: 100, runnerName: "oc-c1" });
    h.clock.now = T0 + CHECK_AFTER_MS + 60_000;
    await h.router.tick();
    // Asked at most every 5 minutes.
    expect(h.store.get(1)?.state).toBe("running");
    h.clock.now = T0 + CHECK_AFTER_MS + 5 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "done", conclusion: "success" });
    expect(h.runner("oc-c1")?.state).toBe("gone");
  });

  it("lost webhooks: a job cancelled while waiting is let go, and its runner removed", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.jobs.set(1, { status: "completed", conclusion: "cancelled", runnerId: null, runnerName: null });
    h.clock.now = T0 + CHECK_AFTER_MS;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "done", conclusion: "cancelled" });
    expect(h.live()).toEqual([]);
  });

  it("a job that ran on a runner not ours is done, and frees the runner counted for it", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    await h.event("in_progress", 1, { runnerId: 9999, runnerName: "someone-elses" });
    expect(h.store.get(1)).toMatchObject({ state: "done", reason: "ran on another runner" });
    await h.router.pump();
    expect(h.live()).toEqual([]);
  });

  it("oc-ci's `duplicate` is a refusal of that attempt only: the job goes to overflow, and the others still get the computer", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = (req) => (req.t === "ci-assign" && req.jobId === "oc-c1" ? { ok: false, code: "duplicate", error: "oc-c1 is already running here" } : { ok: true, index: 2 });
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 100 }));
    expect(o.launches).toHaveLength(1);
    expect(h.live()).toEqual(["oc-o1", "oc-c2"]);
  });

  it("without overflow, a job oc-ci answers `duplicate` for waits and is placed on the next pass", async () => {
    const h = harness();
    await h.event("queued", 1);
    let dup = true;
    h.state.answer = (req) => (req.t === "ci-assign" && dup ? { ok: false, code: "duplicate", error: "already running here" } : { ok: true, index: 0 });
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "queued", reason: "already running here" });
    expect(h.live()).toEqual([]);
    dup = false;
    await h.router.pump();
    expect(h.live()).toEqual(["oc-c2"]);
  });

  it("a failed job GitHub still gives a runner stays failed; the job the runner was counted for gets another", async () => {
    const h = harness();
    h.state.answer = full;
    await h.event("queued", 1);
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)?.state).toBe("rejecting");
    h.state.answer = () => ({ ok: true });
    await h.event("queued", 2);
    await h.router.pump();
    const normal = h.store.runnersIn("pending").find((r) => r.kind === "job")!;
    await h.event("in_progress", 1, { runnerName: normal.name });
    expect(h.store.get(1)).toMatchObject({ state: "rejecting", failCode: "overflow_off", ranOn: "computer" });
    await h.router.pump();
    expect(h.store.runnersIn("pending").filter((r) => r.kind === "job")).toHaveLength(1);
    // Its reject runner is no longer wanted.
    expect(h.store.runnersIn("pending").filter((r) => r.kind === "reject")).toHaveLength(0);
  });
});

describe("CI router while the computer prepares its first golden", () => {
  const noGolden = (req: CiAsk): CiAnswer => (req.t === "ci-assign" ? { ok: false, code: "unavailable", error: "no golden image: no golden pulled yet" } : { ok: true });

  it("overflows free with overflow off: no billing, nothing reserved, ended unmetered, and the window survives a restart", async () => {
    const o = launcher();
    const store = new CiJobStore(sqlStorage());
    const h = harness({ overflow: o.overflow, store });
    h.state.answer = noGolden;
    await h.event("queued", 1);
    await h.router.pump();
    expect(o.launches[0]).toMatchObject({ name: "oc-o1", free: true });
    expect(h.runner("oc-o1")).toMatchObject({ state: "pending", location: "overflow", free: true });
    expect(h.router.overflowReservedUsd(h.clock.now)).toBe(0);
    await h.event("in_progress", 1, { runnerId: 501, runnerName: "oc-o1" });
    await h.event("completed", 1, { runnerId: 501, runnerName: "oc-o1", conclusion: "success" });
    expect(o.finishes).toEqual([{ accountId: "org_1", jobId: 1, size: "2x8", ref: `us-east-1/vm-1/${String(T0)}`, free: true }]);
    // When it first saw the computer preparing is in the queue's storage (a restart keeps it), and it is free until the window ends.
    expect(store.setting("warmup_since")).toBe(String(T0));
    h.clock.now = T0 + WARMUP_FREE_MS - 60_000;
    await h.event("queued", 2);
    await h.router.pump();
    expect(o.launches[1]).toMatchObject({ free: true });
  });

  it("CI off on computers: every job overflows free with overflow off, the computer is never asked, and a failed job gets no reject runner", async () => {
    const o = launcher();
    const h = harness({ overflow: o.overflow, onComputers: false });
    await h.event("queued", 1);
    await h.event("queued", 2, { size: "8x32" });
    await h.router.pump();
    expect(o.launches.map((l) => l.free)).toEqual([true, true]);
    expect(h.live().sort()).toEqual(["oc-o1", "oc-o2"]);
    expect(h.computer.ciPrepare).not.toHaveBeenCalled();
    expect(h.computer.ciAsk).not.toHaveBeenCalled();

    o.ctl.refuse = { outcome: "unavailable", reason: "no region took it" };
    await h.event("queued", 3);
    h.clock.now = T0 + WAIT_MS;
    await h.router.tick();
    h.clock.now = T0 + WAIT_MS + RUNNER_START_MS;
    await h.router.tick();
    await h.router.tick();
    expect(h.store.get(3)).toMatchObject({ state: "failed" });
    expect(h.computer.ciPrepare).not.toHaveBeenCalled();
    expect(h.computer.ciAsk).not.toHaveBeenCalled();
    expect(h.computer.ciLease).not.toHaveBeenCalled();
  });

  it("past the window it is unavailable: overflow off waits and fails, overflow on is billed", async () => {
    const o = launcher();
    const h = harness({ overflow: o.overflow });
    h.state.answer = noGolden;
    await h.event("queued", 1);
    await h.router.pump();
    h.clock.now = T0 + WARMUP_FREE_MS;
    await h.event("queued", 2, { labels: ["opencomputer-x"] });
    await h.router.pump();
    expect(o.launches).toHaveLength(1);
    expect(h.store.get(2)).toMatchObject({ state: "queued", reason: "no golden image: no golden pulled yet" });
    h.ctl.eligibility = { kind: "eligible", overflow: true };
    await h.router.pump();
    expect(o.launches[1]).not.toHaveProperty("free");
    expect(h.store.runnerNamed(o.launches[1]!.name)).toMatchObject({ free: false });
  });

  it("oc-ci not up yet counts as preparing; a computer that ever took a job is never free", async () => {
    const o = launcher();
    const h = harness({ overflow: o.overflow });
    h.state.answer = (req) => (req.t === "ci-assign" ? { ok: false, code: "unavailable", error: "oc-ci is not reachable: connect ENOENT" } : { ok: true });
    await h.event("queued", 1);
    await h.router.pump();
    expect(o.launches[0]).toMatchObject({ free: true });

    const seasoned = harness({ overflow: o.overflow });
    await seasoned.event("queued", 5);
    await seasoned.router.pump();
    expect(seasoned.runner("oc-c1")).toMatchObject({ location: "computer", state: "pending" });
    seasoned.state.answer = noGolden;
    await seasoned.event("queued", 6, { labels: ["opencomputer-x"] });
    await seasoned.router.pump();
    expect(o.launches).toHaveLength(1);
    expect(seasoned.store.get(6)).toMatchObject({ state: "queued", reason: "no golden image: no golden pulled yet" });
  });

  it("other refusals (a host too old, the computer unavailable) stay billed", async () => {
    const o = launcher();
    const h = harness({ overflow: o.overflow });
    h.state.readiness = { state: "unavailable", reason: "the computer's host speaks protocol 6; CI needs 7 (it updates itself)" };
    await h.event("queued", 1);
    await h.router.pump();
    h.state.readiness = { state: "ready" };
    h.state.answer = (req) => (req.t === "ci-assign" ? { ok: false, code: "unavailable", error: "no host that takes CI jobs is connected" } : { ok: true });
    await h.router.pump();
    expect(o.launches).toEqual([]);
    expect(h.store.get(1)?.state).toBe("queued");
  });
});

describe("CI router with overflow", () => {
  it("launches a burst's cloud runners OVERFLOW_LAUNCHES at once, each reserving against the cap before the next starts", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    let inFlight = 0;
    let most = 0;
    const gates: Array<() => void> = [];
    o.ctl.during = async () => {
      most = Math.max(most, ++inFlight);
      await new Promise<void>((resolve) => gates.push(resolve));
      inFlight--;
    };
    for (let id = 1; id <= 20; id++) await h.event("queued", id);
    const pumped = h.router.pump();
    for (let opened = 0; opened < 20; opened++) {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0));
      gates.shift()!();
    }
    await pumped;
    expect(most).toBe(OVERFLOW_LAUNCHES);
    expect(o.launches).toHaveLength(20);
    expect(h.live().filter((name) => name.startsWith("oc-o"))).toHaveLength(20);
    // Every runner row is written before its launch: the sixth launch counts the five in flight.
    expect(o.launches.map((l) => l.reservedUsd)).toEqual([...o.launches.map((l) => l.reservedUsd)].sort((a, b) => a! - b!));
    expect(o.launches[OVERFLOW_LAUNCHES - 1]!.reservedUsd).toBeCloseTo((OVERFLOW_LAUNCHES - 1) * 30 * 0.0012);
  });

  it("stops a pass's launches at the first refusal (AWS throttling, a quota, the cap): the rest wait for the next pass", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    o.ctl.refuse = { outcome: "unavailable", reason: "no region took the overflow runner (us-east-1: ThrottlingException)", code: "overflow_unavailable" };
    for (let id = 1; id <= 20; id++) await h.event("queued", id);
    await h.router.pump();
    expect(o.launches.length).toBeLessThanOrEqual(OVERFLOW_LAUNCHES);
    for (let id = 1; id <= 20; id++) expect(h.store.get(id)).toMatchObject({ state: "queued", reason: "every slot is taken" });
    o.ctl.refuse = null;
    h.clock.now = T0 + RETRY_MS;
    await h.router.tick();
    expect(h.live().filter((name) => name.startsWith("oc-o"))).toHaveLength(20);
  });

  it("launches a cloud runner for a job the computer cannot take, holding no units, and meters it under the job it ran", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    expect(o.launches[0]).toMatchObject({ accountId: "org_1", name: "oc-o1", capUsd: 50, reservedUsd: 0, size: "2x8", labels: ["opencomputer"] });
    expect(h.runner("oc-o1")).toMatchObject({ state: "pending", location: "overflow", overflowRef: `us-east-1/vm-1/${String(T0)}`, githubId: 501, units: 0 });
    expect(o.launches[0]!.jobId).toBe(h.runner("oc-o1")!.id);
    expect(h.store.usedUnits()).toBe(0);
    await h.event("in_progress", 1, { runnerId: 501, runnerName: "oc-o1" });
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ status: "running", ranOn: "overflow" });
    h.clock.now = T0 + 12 * 60_000;
    await h.event("completed", 1, { runnerId: 501, runnerName: "oc-o1", conclusion: "success" });
    expect(o.finishes).toEqual([{ accountId: "org_1", jobId: 1, size: "2x8", ref: `us-east-1/vm-1/${String(T0)}` }]);
    expect(h.runner("oc-o1")).toMatchObject({ state: "gone", overflowRef: null });
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ status: "succeeded", ranOn: "overflow", minutes: 12 });
  });

  it("a finish that fails is retried on the next tick, and the runner keeps its reservation until then", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    o.ctl.finishFails = true;
    await h.event("in_progress", 1, { runnerName: "oc-o1" });
    await h.event("completed", 1, { runnerName: "oc-o1", conclusion: "success" });
    expect(h.runner("oc-o1")).toMatchObject({ state: "gone", overflowRef: expect.any(String) });
    expect(h.router.overflowReservedUsd(h.clock.now)).toBeCloseTo(30 * 0.0012);
    expect(await h.router.tick()).toBe(T0 + TICK_MS);
    o.ctl.finishFails = false;
    await h.router.tick();
    expect(o.finishes).toHaveLength(1);
    expect(h.runner("oc-o1")?.overflowRef).toBeNull();
    expect(h.router.overflowReservedUsd(h.clock.now)).toBe(0);
    expect(await h.router.tick()).toBeNull();
  });

  it("a burst of launches reserves each against the cap: admission sees every cloud runner not yet metered", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.event("queued", 2, { size: "4x16", labels: ["opencomputer-4"] });
    await h.event("queued", 3, { size: "8x32", labels: ["opencomputer-8"] });
    await h.router.pump();
    // 30 minutes each: 2x8 is 1 unit, 4x16 is 2, at $0.0012 per unit-minute.
    expect(o.launches.map((j) => j.reservedUsd)).toEqual([0, 0.036, 0.108]);
    h.clock.now = T0 + 90 * 60_000;
    expect(h.router.overflowReservedUsd(h.clock.now)).toBeCloseTo((90 + 180 + 360) * 0.0012);
  });

  it("billing's refusal (credits, cap) reaches the fail path with its code and words", async () => {
    const o = launcher();
    o.ctl.refuse = { outcome: "refused", reason: "overflow was refused: your prepaid credits are empty", code: "credits_empty" };
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)?.state).toBe("queued");
    // The computer's refusal and overflow's: nothing left behind.
    expect(h.live()).toEqual([]);
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "rejecting", failCode: "credits_empty" });
    expect(h.store.get(1)?.reason).toContain("Overflow was refused: your prepaid credits are empty");
    expect(h.github.failCheck).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: expect.stringContaining("credits are empty") }));
  });

  it("the cap: refused codes other than billing's are overflow_unavailable, and overflow off is overflow_off", async () => {
    const o = launcher();
    o.ctl.refuse = { outcome: "unavailable", reason: "no region took the overflow runner" };
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ failCode: "overflow_unavailable" });
  });

  it("an overflow runner past the run timeout is removed and its cloud runner ended", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    await h.event("in_progress", 1, { runnerId: 501, runnerName: "oc-o1" });
    h.jobs.set(1, { status: "in_progress", conclusion: null, runnerId: 501, runnerName: "oc-o1" });
    h.clock.now = T0 + RUN_TIMEOUT_MS;
    expect(await h.router.tick()).toBeNull();
    expect(h.store.get(1)).toMatchObject({ state: "done", reason: "timed out" });
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 501 }));
    expect(o.finishes.map((f) => f.jobId)).toEqual([1]);
  });

  it("cancelled before its cloud runner took it: overflow is removed before the computer, ended, and metered under minus its runner number", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    await h.event("completed", 1, { conclusion: "cancelled" });
    await h.router.pump();
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 501 }));
    expect(o.finishes).toEqual([expect.objectContaining({ jobId: -h.runner("oc-o1")!.id })]);
    expect(h.live()).toEqual([]);
  });

  it("a job that takes another job's cloud runner is metered for it; the other is still covered by its own", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    expect(h.live()).toEqual(["oc-o1", "oc-o2"]);
    await h.event("in_progress", 2, { runnerId: 501, runnerName: "oc-o1" });
    await h.event("completed", 2, { runnerId: 501, runnerName: "oc-o1", conclusion: "success" });
    expect(o.finishes).toEqual([expect.objectContaining({ jobId: 2, ref: `us-east-1/vm-1/${String(T0)}` })]);
    await h.router.pump();
    expect(o.launches).toHaveLength(2);
    expect(h.live()).toEqual(["oc-o2"]);
  });

  it("a cloud runner that never comes online is removed, ended and replaced; a failed finish is retried and blocks nothing", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    o.ctl.finishFails = true;
    h.clock.now = T0 + RUNNER_START_MS;
    await h.router.tick();
    expect(h.runner("oc-o1")).toMatchObject({ state: "gone", overflowRef: `us-east-1/vm-1/${String(T0)}` });
    expect(h.runner("oc-o2")).toMatchObject({ state: "pending", overflowRef: `us-east-1/vm-2/${String(T0)}` });
    o.ctl.finishFails = false;
    await h.router.tick();
    expect(o.finishes).toEqual([expect.objectContaining({ ref: `us-east-1/vm-1/${String(T0)}`, jobId: -h.runner("oc-o1")!.id })]);
  });

  it("a job that starts on a cloud runner while it is still being launched is matched by name, and the runner is not removed", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    o.ctl.during = async (job) => {
      await h.event("in_progress", 1, { runnerId: 501, runnerName: job.name });
    };
    await h.router.pump();
    expect(h.runner("oc-o1")).toMatchObject({ state: "busy", jobId: 1, overflowRef: `us-east-1/vm-1/${String(T0)}` });
    expect(h.store.get(1)).toMatchObject({ state: "running", ranOn: "overflow" });
    h.clock.now = T0 + RUNNER_START_MS;
    await h.router.tick();
    expect(h.runner("oc-o1")?.state).toBe("busy");
  });

  it("a cloud runner whose job completed while it was being launched is ended once launched", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    o.ctl.during = async (job) => {
      await h.event("in_progress", 1, { runnerName: job.name });
      await h.event("completed", 1, { runnerName: job.name, conclusion: "success" });
    };
    await h.router.pump();
    expect(h.runner("oc-o1")).toMatchObject({ state: "gone", overflowRef: null });
    expect(o.finishes).toEqual([expect.objectContaining({ jobId: 1 })]);
  });
});

describe("CI queue store migration", () => {
  const base = { runId: 9, installationId: "ghi_1", org: "acme", repository: "acme/app", privateRepository: true, headSha: "a".repeat(40), labels: ["opencomputer"], size: "2x8" as const, units: 1, queuedAt: T0, deadline: T0 + 1, workflow: null, jobName: null, url: null };

  /** A queue as the router that bound runners to jobs left it. */
  function legacy(rows: (sql: SqlStorage) => void): SqlStorage {
    const sql = sqlStorage();
    new CiJobStore(sql);
    sql.exec("DELETE FROM settings");
    sql.exec("DELETE FROM runners");
    rows(sql);
    return sql;
  }
  const put = (sql: SqlStorage, jobId: number, state: string, set: Record<string, SqlStorageValue>) => {
    const row: Record<string, SqlStorageValue> = {
      job_id: jobId, run_id: base.runId, installation_id: base.installationId, org: base.org, repository: base.repository, private_repo: 1,
      head_sha: base.headSha, labels: JSON.stringify(base.labels), size: base.size, units: base.units, state, queued_at: base.queuedAt, deadline: base.deadline,
      ...set,
    };
    const keys = Object.keys(row);
    sql.exec(`INSERT INTO jobs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...keys.map((k) => row[k]!));
  };

  it("turns each runner a job held into a runner row; jobs not started wait again; nothing to meter is lost", async () => {
    const sql = legacy((sql) => {
      put(sql, 1, "assigned", { runner_id: 100, runner_name: "opencomputer-1-aa", assigned_at: T0 });
      put(sql, 2, "running", { runner_id: 101, runner_name: "opencomputer-2-bb", assigned_at: T0, started_at: T0 + 1, ran_on: "computer" });
      put(sql, 3, "overflow", { runner_id: 501, runner_name: "oc-overflow-3", assigned_at: T0, overflow_ref: "r3", ran_on: "overflow" });
      put(sql, 4, "overflow", { runner_id: 502, runner_name: "oc-overflow-4", assigned_at: T0, started_at: T0 + 60_000, overflow_ref: "r4", ran_on: "overflow" });
      put(sql, 5, "done", { overflow_ref: "r5", ended_at: T0 + 1, ran_on: "overflow" });
      put(sql, 6, "rejecting", { runner_id: 102, runner_name: "opencomputer-6-cc", assigned_at: T0, ended_at: T0 });
      // Before #1452, an overflow launch set started_at with assigned_at: not started.
      put(sql, 7, "overflow", { runner_id: 503, runner_name: "oc-overflow-7", assigned_at: T0, started_at: T0, overflow_ref: "r7", ran_on: "overflow" });
    });
    const s = new CiJobStore(sql);
    expect(s.get(1)).toMatchObject({ state: "queued", runnerId: null });
    expect(s.runnerNamed("opencomputer-1-aa")).toMatchObject({ state: "pending", location: "computer", githubId: 100, slotKey: "1", units: 1 });
    expect(s.get(2)?.state).toBe("running");
    expect(s.runnerNamed("opencomputer-2-bb")).toMatchObject({ state: "busy", jobId: 2, slotKey: "2" });
    expect(s.get(3)).toMatchObject({ state: "queued", ranOn: null });
    expect(s.runnerNamed("oc-overflow-3")).toMatchObject({ state: "pending", location: "overflow", overflowRef: "r3", units: 0 });
    expect(s.get(4)).toMatchObject({ state: "running", ranOn: "overflow" });
    expect(s.runnerNamed("oc-overflow-4")).toMatchObject({ state: "busy", jobId: 4, overflowRef: "r4" });
    expect(s.runnersWithOverflow().find((r) => r.overflowRef === "r5")).toMatchObject({ state: "gone", jobId: 5 });
    expect(s.runnerNamed("opencomputer-6-cc")).toMatchObject({ kind: "reject", rejectFor: 6, state: "pending" });
    expect(s.get(7)).toMatchObject({ state: "queued", startedAt: null });
    expect(s.runnerNamed("oc-overflow-7")).toMatchObject({ state: "pending", overflowRef: "r7" });
    expect(s.usedUnits()).toBe(2);
    // Once only.
    expect(new CiJobStore(sql).runnersWithOverflow()).toHaveLength(4);

    // The router carries on from there: the queued job is covered by its old runner; finishes meter every ref once.
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow, store: s });
    h.clock.now = T0 + 60_000;
    await h.router.tick();
    expect(o.finishes.map((f) => [f.ref, f.jobId])).toEqual([["r5", 5]]);
    expect(o.launches).toEqual([]);
  });

  it("adds `free` to a runners table from before it: old rows are billed", () => {
    const sql = sqlStorage();
    new CiJobStore(sql);
    sql.exec("DROP TABLE runners");
    sql.exec(
      "CREATE TABLE runners (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, github_id INTEGER, kind TEXT NOT NULL, location TEXT NOT NULL, slot_key TEXT, overflow_ref TEXT, org TEXT NOT NULL, installation_id TEXT NOT NULL, pool TEXT NOT NULL, labels TEXT NOT NULL, size TEXT NOT NULL, units INTEGER NOT NULL, state TEXT NOT NULL, job_id INTEGER, reject_for INTEGER, created_at INTEGER NOT NULL, placed_at INTEGER, started_at INTEGER, ended_at INTEGER, checked_at INTEGER, reason TEXT)",
    );
    sql.exec("INSERT INTO runners (name, kind, location, overflow_ref, org, installation_id, pool, labels, size, units, state, created_at) VALUES ('oc-o9', 'job', 'overflow', 'r9', 'acme', 'ghi_1', '[]', '[]', '2x8', 0, 'pending', ?)", T0);
    const s = new CiJobStore(sql);
    expect(s.runnerNamed("oc-o9")).toMatchObject({ overflowRef: "r9", free: false });
    expect(s.insertRunner({ name: "oc-o10", kind: "job", location: "overflow", org: "acme", installationId: "ghi_1", pool: "[]", labels: [], size: "2x8", units: 0, createdAt: T0, free: true }).free).toBe(true);
  });
});

describe("CI queue overflow wiring", () => {
  const github = { jitRunner: vi.fn(), deleteRunner: vi.fn() };

  it("is unavailable without the CI_OVERFLOW_* settings", async () => {
    const o = ciQueueOverflow({}, github);
    expect(o).toBe(unavailableOverflow);
    expect(await o.launch({} as OverflowJob)).toMatchObject({ outcome: "unavailable" });
  });

  it("is the cloud runner launcher with them, refusing without a billing service rather than running free", async () => {
    const o = ciQueueOverflow(
      { CI_OVERFLOW_AWS_ACCOUNT_ID: "123456789012", CI_OVERFLOW_AWS_ACCESS_KEY_ID: "AKID", CI_OVERFLOW_AWS_SECRET_ACCESS_KEY: "secret" },
      github,
    );
    expect(o).toBeInstanceOf(CloudRunnerOverflow);
    expect(typeof o.finish).toBe("function");
    const out = await o.launch({ accountId: "org_1", org: "acme", installationId: "ghi_1", jobId: 1, name: "oc-ovf-1", size: "2x8", labels: ["opencomputer"], capUsd: 50 });
    expect(out).toMatchObject({ outcome: "unavailable", code: "overflow_unavailable" });
    expect(github.jitRunner).not.toHaveBeenCalled();
  });
});
