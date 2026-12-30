// Work 168 PR 4: the CI routing rule (src/actors/ci-queue/route.ts), as decisions.

import { describe, expect, it } from "vitest";

import { BURST_UNITS, WAIT_MS, eligibilityOf, failMessage, rejectText, route, type RouteInput } from "../src/actors/ci-queue/route.js";

const base: RouteInput = {
  eligibility: { kind: "eligible", overflow: false },
  computer: { state: "ready" },
  units: 1,
  usedUnits: 0,
  hostFull: false,
  now: 1_000,
  deadline: 1_000 + WAIT_MS,
};

describe("route", () => {
  it("a job waits 10 minutes for a slot", () => {
    expect(WAIT_MS).toBe(10 * 60_000);
  });

  it("assigns to a free slot; past 4 units it is a burst, past 8 it does not fit", () => {
    expect(route(base)).toEqual({ action: "assign", burst: false });
    expect(route({ ...base, usedUnits: 3 })).toEqual({ action: "assign", burst: false });
    expect(route({ ...base, usedUnits: 4 })).toEqual({ action: "assign", burst: true });
    expect(route({ ...base, usedUnits: 4, units: 4 })).toEqual({ action: "assign", burst: true });
    expect(route({ ...base, usedUnits: BURST_UNITS - 1, units: 2 })).toEqual({ action: "wait", why: "every slot is taken" });
  });

  it("does not assign when the host said full in this pass", () => {
    expect(route({ ...base, usedUnits: 5, hostFull: true })).toEqual({ action: "wait", why: "every slot is taken" });
  });

  it("not Max and CI off fail at once, whatever the deadline", () => {
    expect(route({ ...base, eligibility: { kind: "ineligible", code: "not_max" } })).toEqual({ action: "fail", code: "not_max" });
    expect(route({ ...base, eligibility: { kind: "ineligible", code: "ci_disabled" } })).toEqual({ action: "fail", code: "ci_disabled" });
  });

  it("an unknown plan waits, then fails at the deadline", () => {
    expect(route({ ...base, eligibility: { kind: "unknown" } }).action).toBe("wait");
    expect(route({ ...base, eligibility: { kind: "unknown" }, now: base.deadline })).toEqual({ action: "fail", code: "plan_unknown" });
  });

  it("overflows when full and overflow is on, once per pass", () => {
    const full = { ...base, usedUnits: 8, eligibility: { kind: "eligible" as const, overflow: true } };
    expect(route(full)).toEqual({ action: "overflow" });
    expect(route({ ...full, overflowRefused: "cap reached" })).toEqual({ action: "wait", why: "every slot is taken" });
    expect(route({ ...full, overflowRefused: "cap reached", now: base.deadline })).toEqual({ action: "fail", code: "no_slot", detail: "cap reached" });
  });

  it("a waking or unavailable computer waits (the wake counts against the deadline), then fails", () => {
    expect(route({ ...base, computer: { state: "waking" } })).toEqual({ action: "wait", why: "the computer is waking" });
    expect(route({ ...base, computer: { state: "unavailable", reason: "the host is old" } })).toEqual({ action: "wait", why: "the host is old" });
    expect(route({ ...base, computer: { state: "asleep" }, now: base.deadline })).toEqual({ action: "fail", code: "no_slot", detail: "the computer is waking" });
  });

  it("a computer preparing its first golden overflows free, even with overflow off; once, then waits and fails as unavailable", () => {
    const preparing = { ...base, computer: { state: "preparing" as const, reason: "no golden image: none pulled" } };
    expect(route(preparing)).toEqual({ action: "overflow", free: true });
    expect(route({ ...preparing, eligibility: { kind: "eligible", overflow: true } })).toEqual({ action: "overflow", free: true });
    expect(route({ ...preparing, overflowRefused: "no region took it" })).toEqual({ action: "wait", why: "no golden image: none pulled" });
    expect(route({ ...preparing, overflowRefused: "no region took it", now: base.deadline })).toEqual({ action: "fail", code: "no_slot", detail: "no region took it" });
    // Not Max, CI off and an unknown plan are as they were.
    expect(route({ ...preparing, eligibility: { kind: "ineligible", code: "not_max" } })).toEqual({ action: "fail", code: "not_max" });
    expect(route({ ...preparing, eligibility: { kind: "ineligible", code: "ci_disabled" } })).toEqual({ action: "fail", code: "ci_disabled" });
    expect(route({ ...preparing, eligibility: { kind: "unknown" } }).action).toBe("wait");
  });

  it("CI off on computers (CI_ON_COMPUTERS=off) overflows free, even with a free slot and overflow off; refused, it waits then fails", () => {
    const off = { ...base, computer: { state: "off" as const } };
    expect(route(off)).toEqual({ action: "overflow", free: true });
    expect(route({ ...off, eligibility: { kind: "eligible", overflow: true } })).toEqual({ action: "overflow", free: true });
    expect(route({ ...off, overflowRefused: "no region took it" })).toEqual({ action: "wait", why: "overflow did not take it" });
    expect(route({ ...off, overflowRefused: "no region took it", now: base.deadline })).toEqual({ action: "fail", code: "no_slot", detail: "no region took it" });
    expect(route({ ...off, eligibility: { kind: "ineligible", code: "not_max" } })).toEqual({ action: "fail", code: "not_max" });
  });
});

describe("eligibilityOf", () => {
  const on = { enabled: true, overflow: true };
  it("Max with CI on is eligible, carrying overflow", () => {
    expect(eligibilityOf(on, { known: true, usagePlan: "max" })).toEqual({ kind: "eligible", overflow: true });
  });
  it("not Max fails first, so its link is the upgrade", () => {
    expect(eligibilityOf({ enabled: false, overflow: false }, { known: true, usagePlan: "pro" })).toEqual({ kind: "ineligible", code: "not_max" });
  });
  it("CI off fails even when the plan is unknown", () => {
    expect(eligibilityOf({ enabled: false, overflow: false }, { known: false, usagePlan: null })).toEqual({ kind: "ineligible", code: "ci_disabled" });
    expect(eligibilityOf(on, { known: false, usagePlan: null })).toEqual({ kind: "unknown" });
  });
});

describe("failMessage", () => {
  it("links to billing or the CI page on the app's origin", () => {
    expect(failMessage("not_max", "https://app.test/").link).toBe("https://app.test/billing");
    expect(failMessage("ci_disabled", "https://app.test").link).toBe("https://app.test/ci");
    expect(failMessage("no_slot", "https://app.test").link).toBe("https://app.test/ci#overflow");
    expect(failMessage("no_slot", "https://app.test", "every slot is taken").text).toMatch(/^Every slot is taken\. /);
    expect(failMessage("no_slot", "https://app.test").title).toBe("No OpenComputer CI slot was free for 10 minutes");
    expect(failMessage("plan_unknown", "https://app.test").text).toContain("10 minutes");
  });
  it("the reject text is printable ASCII within 1000 characters", () => {
    const text = rejectText({ title: "Tést\n", text: "x".repeat(2_000), link: "https://a" });
    expect(text.length).toBe(1_000);
    expect(/^[\x20-\x7e]*$/.test(text)).toBe(true);
  });
});
