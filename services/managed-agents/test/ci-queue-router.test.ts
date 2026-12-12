// Work 168 PR 4: the CI queue's router (src/actors/ci-queue/router.ts) over a real SQLite store,
// with GitHub, the computer and the clock faked: idempotency, assignment, the wait and its
// deadline, the fail path, runner swaps and releases, and the reaper.

import { describe, expect, it, vi } from "vitest";

import type { CiAnswer, CiAsk, CiReadiness } from "../src/actors/computer/contract.js";
import type { CiJobEvent } from "../src/actors/ci-queue/contract.js";
import { unavailableOverflow, type OverflowFinish, type OverflowJob, type OverflowLauncher } from "../src/actors/ci-queue/overflow.js";
import { ciQueueOverflow } from "../src/actors/ci-queue/overflow-wiring.js";
import { CloudRunnerOverflow } from "../src/ci-overflow/launcher.js";
import type { Eligibility } from "../src/actors/ci-queue/route.js";
import { ASSIGN_TIMEOUT_MS, CiRouter, LEASE_MS, RUN_TIMEOUT_MS } from "../src/actors/ci-queue/router.js";
import { CiJobStore } from "../src/actors/ci-queue/store.js";
import { sqlStorage } from "./fixtures/computer-sql.js";

const T0 = 1_700_000_000_000;

function harness(opts: { eligibility?: Eligibility; overflow?: OverflowLauncher } = {}) {
  const clock = { now: T0 };
  let nextRunner = 100;
  const store = new CiJobStore(sqlStorage());
  const github = {
    jitRunner: vi.fn(async (r: { name: string }) => ({ runnerId: nextRunner++, name: r.name, encodedJitConfig: "jit-secret" })),
    deleteRunner: vi.fn(async (_r: { runnerId: number }) => undefined),
    failCheck: vi.fn(async () => true),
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
    runnerName: (jobId) => `oc-${String(jobId)}`,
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
  return { clock, store, github, computer, state, ctl, router, event };
}

describe("CI router", () => {
  it("queues a job and assigns it to the computer with a JIT runner, leasing the computer busy", async () => {
    const h = harness();
    expect(await h.event("queued", 1)).toEqual({ outcome: "taken", state: "queued" });
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "assigned", runnerId: 100, runnerName: "oc-1" });
    expect(h.computer.ciPrepare).toHaveBeenCalledWith(true);
    expect(h.computer.ciAsk).toHaveBeenCalledWith({ t: "ci-assign", jobId: "1", size: "2x8", jitConfig: "jit-secret" });
    expect(h.github.jitRunner).toHaveBeenCalledWith({ org: "acme", installationId: "ghi_1", name: "oc-1", labels: ["opencomputer"] });
    expect(h.computer.ciLease).toHaveBeenLastCalledWith(T0 + LEASE_MS);
  });

  it("is idempotent: a redelivery and a second queued for the job change nothing", async () => {
    const h = harness();
    const e = { action: "queued" as const, deliveryId: "same", jobId: 1, runId: 9, installationId: "ghi_1", githubInstallationId: 42, org: "acme", repository: "acme/app", privateRepository: true, headSha: "a".repeat(40), labels: ["opencomputer"], size: "2x8" as const };
    expect((await h.router.event(e)).outcome).toBe("taken");
    expect((await h.router.event(e)).outcome).toBe("duplicate");
    await h.router.pump();
    expect(await h.event("queued", 1)).toEqual({ outcome: "duplicate", state: "assigned" });
    await h.router.pump();
    expect(h.github.jitRunner).toHaveBeenCalledTimes(1);
  });

  it("runs, completes and deletes a runner that did not remove itself; the lease ends", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    expect((await h.event("in_progress", 1, { runnerId: 100, runnerName: "oc-1" })).state).toBe("running");
    h.clock.now = T0 + 3 * 60_000;
    expect(await h.event("completed", 1, { runnerId: 100, conclusion: "success" })).toEqual({ outcome: "taken", state: "done" });
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ status: "succeeded", ranOn: "computer", minutes: 3, reason: null });
    expect(h.github.deleteRunner).toHaveBeenCalledWith({ org: "acme", installationId: "ghi_1", runnerId: 100 });
    expect(await h.event("completed", 1, { runnerId: 100 })).toEqual({ outcome: "duplicate", state: "done" });
    await h.router.tick();
    expect(h.computer.ciLease).toHaveBeenLastCalledWith(0);
  });

  it("counts units: an 8x32 job takes 4, and the host's full stops a burst", async () => {
    const h = harness();
    await h.event("queued", 1, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 2, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 3);
    h.state.answer = (req) => (req.t === "ci-assign" && req.jobId === "2" ? { ok: false, code: "full", error: "no memory" } : { ok: true });
    await h.router.pump();
    expect(h.store.get(1)?.state).toBe("assigned");
    expect(h.store.get(2)?.state).toBe("queued");
    // After `full`, nothing else is tried on the host in that pass; the unused runner is deleted.
    expect(h.store.get(3)?.state).toBe("queued");
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 101 }));
    expect(h.store.usedUnits()).toBe(4);
  });

  it("waits for a slot, then fails at 10 minutes with a check run and a reject runner", async () => {
    const h = harness();
    h.state.answer = (req) => (req.t === "ci-assign" && !req.reject ? { ok: false, code: "full" } : { ok: true });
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
    const reject = h.computer.ciAsk.mock.calls.map((c) => c[0]).find((r) => r.t === "ci-assign" && r.reject);
    expect(reject).toMatchObject({ t: "ci-assign", jobId: "1", size: "2x8" });
    expect((reject as { reject: string }).reject).toContain("https://app.test/ci#overflow");
    expect(h.store.get(1)).toMatchObject({ state: "rejecting", failCode: "overflow_off" });
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ id: "1", status: "failed", reason: "overflow_off", ranOn: null });
    // A reject holds no units.
    expect(h.store.usedUnits()).toBe(0);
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

  it("a public repository and a personal account fail on the webhook, with no runner", async () => {
    const h = harness();
    expect((await h.event("queued", 1, { privateRepository: false })).state).toBe("failed");
    expect((await h.event("queued", 2, { org: null })).state).toBe("failed");
    expect(h.github.failCheck).toHaveBeenCalledTimes(2);
    expect(h.github.jitRunner).not.toHaveBeenCalled();
  });

  it("a waking computer: the wake counts against the wait; a computer still down gets no reject", async () => {
    const h = harness();
    h.state.readiness = { state: "waking" };
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "queued", reason: "the computer is waking" });
    // The wake counts against the same 10 minutes from `queued`; one tick short, it still waits.
    h.clock.now = T0 + 10 * 60_000 - 1;
    await h.router.tick();
    expect(h.store.get(1)?.state).toBe("queued");
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)?.state).toBe("failed");
    expect(h.computer.ciAsk).not.toHaveBeenCalled();
  });

  it("billing that throws is an unknown plan: the job waits", async () => {
    const h = harness();
    h.ctl.throws = true;
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "queued", reason: "confirming the plan" });
    h.ctl.throws = false;
    await h.router.pump();
    expect(h.store.get(1)?.state).toBe("assigned");
  });

  it("a size the golden does not serve sends only that size elsewhere: the 2x8 jobs behind it still get the computer", async () => {
    const launch = vi.fn(async () => ({ outcome: "launched" as const, ref: "lvm-1" }));
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: { launch } });
    h.state.answer = (req) =>
      req.t === "ci-assign" && req.size !== "2x8" ? { ok: false, code: "unsupported-size", error: "golden serves 2x8" } : { ok: true, index: 1 };
    await h.event("queued", 1, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 2);
    await h.event("queued", 3, { size: "8x32", labels: ["opencomputer-8cpu"] });
    await h.event("queued", 4);
    await h.router.pump();
    expect(h.store.get(1)?.state).toBe("overflow");
    expect(h.store.get(2)?.state).toBe("assigned");
    expect(h.store.get(3)?.state).toBe("overflow");
    expect(h.store.get(4)?.state).toBe("assigned");
    // The second 8x32 is not offered to the computer again in the pass.
    expect(h.computer.ciAsk.mock.calls.filter((c) => c[0].t === "ci-assign" && c[0].size === "8x32")).toHaveLength(1);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("overflow takes a job the computer cannot, and holds no units for it", async () => {
    const launch = vi.fn(async () => ({ outcome: "launched" as const, ref: "lvm-1" }));
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: { launch } });
    h.state.answer = () => ({ ok: false, code: "full" });
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)?.state).toBe("overflow");
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ accountId: "org_1", jobId: 1, capUsd: 50 }));
    expect(h.store.usedUnits()).toBe(0);
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ status: "running", ranOn: "overflow" });
  });

  it("an overflow refusal fails the job at its deadline with overflow's reason code", async () => {
    const launch = vi.fn(async () => ({ outcome: "refused" as const, reason: "the overflow cap is reached", code: "cap_reached" }));
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: { launch } });
    h.state.answer = (req) => (req.t === "ci-assign" && !req.reject ? { ok: false, code: "full" } : { ok: true });
    await h.event("queued", 1);
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "rejecting", failCode: "cap_reached" });
  });

  it("a job that starts on another job's runner takes it; the other takes the starter's", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    expect(h.store.get(1)?.runnerId).toBe(100);
    expect(h.store.get(2)?.runnerId).toBe(101);
    await h.event("in_progress", 2, { runnerId: 100, runnerName: "oc-1" });
    expect(h.store.get(2)).toMatchObject({ state: "running", runnerId: 100 });
    expect(h.store.get(1)).toMatchObject({ state: "assigned", runnerId: 101 });
    await h.event("in_progress", 1, { runnerId: 101 });
    expect(h.store.get(1)).toMatchObject({ state: "running", runnerId: 101 });
    expect(h.store.usedUnits()).toBe(2);
  });

  it("a job cancelled while assigned hands its runner to a waiting job with its labels", async () => {
    const h = harness();
    h.state.answer = (req) => (req.t === "ci-assign" && req.jobId === "2" ? { ok: false, code: "full" } : { ok: true });
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    expect(h.store.get(2)?.state).toBe("queued");
    h.github.deleteRunner.mockClear();
    await h.event("completed", 1, { conclusion: "cancelled" });
    expect(h.store.get(1)?.state).toBe("done");
    expect(h.store.get(2)).toMatchObject({ state: "assigned", runnerId: 100 });
    expect(h.github.deleteRunner).not.toHaveBeenCalled();
  });

  it("a runner no job started on is taken back and the job assigned again", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.clock.now = T0 + ASSIGN_TIMEOUT_MS;
    await h.router.tick();
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 100 }));
    expect(h.store.get(1)).toMatchObject({ state: "assigned", runnerId: 101 });
  });

  it("a runner GitHub will not delete (busy) is kept: its job did start", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.github.deleteRunner.mockRejectedValueOnce(new Error("runner is busy"));
    h.clock.now = T0 + ASSIGN_TIMEOUT_MS;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "assigned", runnerId: 100 });
  });

  it("a running job past the run timeout ends and frees its units", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    await h.event("in_progress", 1, { runnerId: 100 });
    h.clock.now = T0 + RUN_TIMEOUT_MS;
    expect(await h.router.tick()).toBeNull();
    expect(h.store.get(1)).toMatchObject({ state: "done", reason: "timed out" });
    expect(h.store.usedUnits()).toBe(0);
  });

  it("the alarm comes back in 15 seconds while a job waits, sooner at its deadline", async () => {
    const h = harness();
    h.state.readiness = { state: "waking" };
    await h.event("queued", 1);
    expect(await h.router.tick()).toBe(T0 + 15_000);
    h.clock.now = T0 + 10 * 60_000 - 5_000;
    expect(await h.router.tick()).toBe(T0 + 10 * 60_000);
  });
});

describe("CI router with overflow (work 168 PR 5)", () => {
  function launcher() {
    let n = 0;
    const launches: OverflowJob[] = [];
    const finishes: OverflowFinish[] = [];
    const ctl = { finishFails: false, refuse: null as null | { outcome: "refused" | "unavailable"; reason: string; code?: string } };
    const overflow: OverflowLauncher = {
      launch: vi.fn(async (job: OverflowJob) => {
        launches.push(job);
        if (ctl.refuse) return ctl.refuse;
        n++;
        return { outcome: "launched" as const, ref: `us-east-1/vm-${String(n)}/${String(T0)}`, runnerId: 500 + n, runnerName: `oc-overflow-${String(job.jobId)}` };
      }),
      finish: vi.fn(async (done: OverflowFinish) => {
        if (ctl.finishFails) throw new Error("usage endpoint returned 502");
        finishes.push(done);
      }),
    };
    return { overflow, launches, finishes, ctl };
  }
  const full = (req: CiAsk): CiAnswer => (req.t === "ci-assign" && !req.reject ? { ok: false, code: "full" } : { ok: true });

  it("keeps the cloud runner's ref and JIT runner, and finishes (ends and meters) it when GitHub says the job completed", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "overflow", ranOn: "overflow", overflowRef: `us-east-1/vm-1/${String(T0)}`, runnerId: 501 });
    await h.event("in_progress", 1, { runnerId: 501 });
    expect(h.store.get(1)?.state).toBe("overflow");
    h.clock.now = T0 + 12 * 60_000;
    await h.event("completed", 1, { runnerId: 501, conclusion: "success" });
    expect(o.finishes).toEqual([{ accountId: "org_1", jobId: 1, size: "2x8", ref: `us-east-1/vm-1/${String(T0)}` }]);
    expect(h.store.get(1)).toMatchObject({ state: "done", overflowRef: null });
    expect(h.store.recent(h.clock.now)[0]).toMatchObject({ status: "succeeded", ranOn: "overflow", minutes: 12 });
  });

  it("a finish that fails is retried on the next tick, and the job keeps its reservation until then", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    o.ctl.finishFails = true;
    await h.event("completed", 1, { runnerId: 501, conclusion: "success" });
    expect(h.store.get(1)).toMatchObject({ state: "done", overflowRef: expect.any(String) });
    expect(h.router.overflowReservedUsd(h.clock.now)).toBeCloseTo(30 * 0.0012);
    expect(await h.router.tick()).toBe(T0 + 5 * 60_000);
    o.ctl.finishFails = false;
    await h.router.tick();
    expect(o.finishes).toHaveLength(1);
    expect(h.store.get(1)?.overflowRef).toBeNull();
    expect(h.router.overflowReservedUsd(h.clock.now)).toBe(0);
  });

  it("a burst of launches reserves each against the cap: admission sees every running overflow job", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.event("queued", 2, { size: "4x16", labels: ["opencomputer-4"] });
    await h.event("queued", 3, { size: "8x32", labels: ["opencomputer-8"] });
    await h.router.pump();
    // 30 minutes each: 2x8 is 1 unit, 4x16 is 2, at $0.0012 per unit-minute.
    expect(o.launches.map((j) => j.reservedUsd)).toEqual([0, 0.036, 0.108]);
    expect(o.launches.every((j) => j.capUsd === 50)).toBe(true);
    // A job that runs past 30 minutes reserves its minutes so far.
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
    h.clock.now = T0 + 10 * 60_000;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "rejecting", failCode: "credits_empty" });
    expect(h.store.get(1)?.reason).toContain("Overflow was refused: your prepaid credits are empty");
    expect(h.github.failCheck).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: expect.stringContaining("credits are empty") }));
  });

  it("the reaper ends an overflow job past the run timeout, removes its runner and finishes its cloud runner", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    h.clock.now = T0 + RUN_TIMEOUT_MS;
    expect(await h.router.tick()).toBeNull();
    expect(h.store.get(1)).toMatchObject({ state: "done", reason: "timed out", overflowRef: null });
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 501 }));
    expect(o.finishes.map((f) => f.jobId)).toEqual([1]);
  });

  it("a job cancelled before its cloud runner's JIT runner took it hands the cloud runner to a waiting job with its labels", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    o.ctl.refuse = { outcome: "unavailable", reason: "no region took the overflow runner" };
    await h.event("queued", 2);
    await h.router.pump();
    expect(h.store.get(2)?.state).toBe("queued");
    h.github.deleteRunner.mockClear();
    await h.event("completed", 1, { conclusion: "cancelled" });
    expect(h.store.get(1)).toMatchObject({ state: "done", overflowRef: null, ranOn: null });
    expect(h.store.get(2)).toMatchObject({ state: "overflow", runnerId: 501, overflowRef: `us-east-1/vm-1/${String(T0)}` });
    expect(o.finishes).toEqual([]);
    expect(h.github.deleteRunner).not.toHaveBeenCalled();
  });

  it("with no job to take it, a cancelled overflow job's runner is removed and its cloud runner finished", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    await h.event("completed", 1, { conclusion: "cancelled" });
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 501 }));
    expect(o.finishes.map((f) => f.jobId)).toEqual([1]);
  });

  it("a job that starts on another job's overflow runner takes its cloud runner; the other launches anew", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    o.ctl.refuse = { outcome: "unavailable", reason: "busy" };
    await h.event("queued", 2);
    await h.router.pump();
    await h.event("in_progress", 2, { runnerId: 501 });
    expect(h.store.get(2)).toMatchObject({ state: "overflow", ranOn: "overflow", runnerId: 501, overflowRef: `us-east-1/vm-1/${String(T0)}` });
    expect(h.store.get(1)).toMatchObject({ state: "queued", overflowRef: null, overflowAttempt: 1, runnerId: null });
    o.ctl.refuse = null;
    await h.router.pump();
    expect(o.launches.at(-1)).toMatchObject({ jobId: 1, attempt: 1 });
    expect(h.store.get(1)).toMatchObject({ state: "overflow", runnerId: 502 });
    await h.event("completed", 2, { runnerId: 501, conclusion: "success" });
    expect(o.finishes).toEqual([expect.objectContaining({ jobId: 2, ref: `us-east-1/vm-1/${String(T0)}` })]);
  });

  it("a swap that hands a job an overflow runner no job starts on: the runner is taken back and the job routed again", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    h.state.answer = () => ({ ok: true });
    await h.event("queued", 2);
    await h.router.pump();
    const minted = h.store.get(2)!.runnerId!;
    // GitHub gives the overflow job the runner minted for job 2; job 2 inherits a cloud runner that never takes it.
    await h.event("in_progress", 1, { runnerId: minted });
    expect(h.store.get(1)).toMatchObject({ state: "running", runnerId: minted });
    expect(h.store.get(2)).toMatchObject({ state: "overflow", runnerId: 501, overflowRef: `us-east-1/vm-1/${String(T0)}` });
    h.clock.now = T0 + ASSIGN_TIMEOUT_MS - 1;
    await h.router.tick();
    expect(h.store.get(2)?.state).toBe("overflow");
    h.clock.now = T0 + ASSIGN_TIMEOUT_MS;
    await h.router.tick();
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 501 }));
    expect(o.finishes).toEqual([expect.objectContaining({ jobId: 2, ref: `us-east-1/vm-1/${String(T0)}` })]);
    expect(h.store.get(2)).toMatchObject({ state: "assigned", overflowRef: null, overflowAttempt: 1 });
    expect(h.store.get(2)?.runnerId).not.toBe(501);
  });

  it("a runner handed on in a swap keeps its age: a stale one is taken back 15 minutes after it was launched", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    h.clock.now = T0 + 10 * 60_000;
    h.state.answer = () => ({ ok: true });
    await h.event("queued", 2);
    await h.router.pump();
    await h.event("in_progress", 1, { runnerId: h.store.get(2)!.runnerId! });
    expect(h.store.get(2)).toMatchObject({ state: "overflow", runnerId: 501, assignedAt: T0 });
    h.clock.now = T0 + ASSIGN_TIMEOUT_MS;
    await h.router.tick();
    expect(o.finishes).toEqual([expect.objectContaining({ jobId: 2, ref: `us-east-1/vm-1/${String(T0)}` })]);
    expect(h.store.get(2)).toMatchObject({ state: "assigned", overflowRef: null, overflowAttempt: 1 });
  });

  it("an overflow runner whose finish fails is kept until it is ended; then its job is routed again", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    o.ctl.finishFails = true;
    h.clock.now = T0 + ASSIGN_TIMEOUT_MS;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "overflow", runnerId: null, overflowRef: `us-east-1/vm-1/${String(T0)}` });
    o.ctl.finishFails = false;
    await h.router.tick();
    expect(o.launches.at(-1)).toMatchObject({ jobId: 1, attempt: 1 });
    expect(h.store.get(1)).toMatchObject({ state: "overflow", runnerId: 502, overflowRef: `us-east-1/vm-2/${String(T0)}` });
  });

  it("a job handed a runner in a swap is not started, whatever start it had: the reaper takes back the runner", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    // Job 2's row as a launch before #1452 left it: started at its launch, though no job started on its cloud runner.
    h.store.update(2, { startedAt: h.store.get(2)!.assignedAt });
    // GitHub gives job 2's runner to job 1; job 2 takes job 1's cloud runner, which never comes online.
    await h.event("in_progress", 1, { runnerId: 502 });
    expect(h.store.get(2)).toMatchObject({ state: "overflow", runnerId: 501, startedAt: null });
    h.clock.now = T0 + ASSIGN_TIMEOUT_MS;
    await h.router.tick();
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 501 }));
    expect(o.finishes).toEqual([expect.objectContaining({ jobId: 2, ref: `us-east-1/vm-1/${String(T0)}` })]);
    expect(h.store.get(2)).toMatchObject({ state: "overflow", overflowAttempt: 1, runnerId: 503 });
  });

  it("an overflow row a launch before #1452 marked started (started at its launch) is taken back once the store opens", async () => {
    const sql = sqlStorage();
    const before = new CiJobStore(sql);
    const job = { runId: 9, installationId: "ghi_1", org: "acme", repository: "acme/app", privateRepository: true, headSha: "a".repeat(40), labels: ["opencomputer"], size: "2x8" as const, units: 1, queuedAt: T0, deadline: T0 + 1, workflow: null, jobName: null, url: null };
    before.insert({ ...job, jobId: 1 });
    before.insert({ ...job, jobId: 2 });
    before.update(1, { state: "overflow", ranOn: "overflow", runnerId: 501, overflowRef: "r1", assignedAt: T0, startedAt: T0 });
    before.update(2, { state: "overflow", ranOn: "overflow", runnerId: 502, overflowRef: "r2", assignedAt: T0, startedAt: T0 + 60_000 });
    // As a queue opened only by code before this change: rows written, the migration not yet run.
    sql.exec("DELETE FROM settings WHERE key = 'overflow_launch_start_cleared'");
    const after = new CiJobStore(sql);
    expect(after.get(1)?.startedAt).toBeNull();
    expect(after.get(2)?.startedAt).toBe(T0 + 60_000);
    // Once only: a row like it later is the router's own.
    after.update(1, { startedAt: T0 });
    expect(new CiJobStore(sql).get(1)?.startedAt).toBe(T0);
  });

  it("oc-ci's `duplicate` (the slot minted for the job runs another job, which took it in a swap) is a refusal: the job goes to overflow, never assigned without a runner", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    await h.event("queued", 1);
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "assigned", runnerId: 100 });
    // Job 2 starts on the runner minted for job 1: job 1 waits again, while oc-ci's clone for job 1 runs job 2.
    await h.event("queued", 2);
    await h.event("in_progress", 2, { runnerId: 100 });
    expect(h.store.get(1)).toMatchObject({ state: "queued", runnerId: null });
    h.state.answer = (req) => (req.t === "ci-assign" && req.jobId === "1" ? { ok: false, code: "duplicate", error: "job 1 is already running here" } : { ok: true, index: 2 });
    await h.event("queued", 3);
    await h.router.pump();
    expect(h.github.deleteRunner).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 101 }));
    expect(h.store.get(1)).toMatchObject({ state: "overflow", runnerId: 501 });
    // Only job 1 looks elsewhere: job 3 still gets the computer.
    expect(h.store.get(3)).toMatchObject({ state: "assigned", runnerId: 102 });
  });

  it("without overflow, a job oc-ci answers `duplicate` for waits and is asked again on the next pass", async () => {
    const h = harness();
    await h.event("queued", 1);
    let dup = true;
    h.state.answer = (req) => (req.t === "ci-assign" && dup ? { ok: false, code: "duplicate", error: "job 1 is already running here" } : { ok: true, index: 0 });
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "queued", runnerId: null, reason: "job 1 is already running here" });
    dup = false;
    await h.router.pump();
    expect(h.store.get(1)).toMatchObject({ state: "assigned", runnerId: 101 });
  });

  it("a swap never hands on a runner that does not exist: the holder of a starter assigned without one is routed again at once", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.event("queued", 2);
    await h.router.pump();
    // Job 1 as a `duplicate` answer used to leave it: assigned, holding no runner.
    h.store.update(1, { state: "assigned", runnerId: null, runnerName: null, ranOn: null, overflowRef: null });
    await h.event("in_progress", 1, { runnerId: 502 });
    expect(h.store.get(1)).toMatchObject({ state: "overflow", runnerId: 502 });
    expect(h.store.get(2)).toMatchObject({ state: "queued", runnerId: null, assignedAt: null });
    await h.router.pump();
    expect(h.store.get(2)).toMatchObject({ state: "overflow", runnerId: 503 });
  });

  it("a job assigned without a runner (left by older code) is routed again on the next tick, not 15 minutes later", async () => {
    const h = harness();
    await h.event("queued", 1);
    await h.router.pump();
    h.store.update(1, { runnerId: null, runnerName: null });
    h.clock.now = T0 + 15_000;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "assigned", runnerId: 101, assignedAt: T0 + 15_000 });
  });

  it("an overflow job that started on its cloud runner is not taken back", async () => {
    const o = launcher();
    const h = harness({ eligibility: { kind: "eligible", overflow: true }, overflow: o.overflow });
    h.state.answer = full;
    await h.event("queued", 1);
    await h.router.pump();
    h.clock.now = T0 + 60_000;
    await h.event("in_progress", 1, { runnerId: 501 });
    h.clock.now = T0 + 2 * ASSIGN_TIMEOUT_MS;
    await h.router.tick();
    expect(h.store.get(1)).toMatchObject({ state: "overflow", runnerId: 501, startedAt: T0 + 60_000 });
    expect(h.github.deleteRunner).not.toHaveBeenCalledWith(expect.objectContaining({ runnerId: 501 }));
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
      { CI_OVERFLOW_AWS_ACCOUNT_ID: "111122223333", CI_OVERFLOW_AWS_ACCESS_KEY_ID: "AKID", CI_OVERFLOW_AWS_SECRET_ACCESS_KEY: "secret" },
      github,
    );
    expect(o).toBeInstanceOf(CloudRunnerOverflow);
    expect(typeof o.finish).toBe("function");
    const out = await o.launch({ accountId: "org_1", org: "acme", installationId: "ghi_1", jobId: 1, size: "2x8", labels: ["opencomputer"], capUsd: 50 });
    expect(out).toMatchObject({ outcome: "unavailable", code: "overflow_unavailable" });
    expect(github.jitRunner).not.toHaveBeenCalled();
  });
});
