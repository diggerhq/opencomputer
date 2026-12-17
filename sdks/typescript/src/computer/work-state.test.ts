import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { QUIET_GRACE_MS, helperOpen, partOf, sessionArchived, workState } from "./work-state.js";
import type { WorkFacts, WorkState } from "./work-state.js";

const NOW = Date.parse("2026-12-17T12:00:00Z");

/** Open work that owes nothing: resting. */
const facts = (over: Partial<WorkFacts> = {}): WorkFacts => ({
  endedAt: null,
  finishedAt: null,
  asksForMe: 0,
  running: false,
  waiting: false,
  hearNextAt: null,
  now: NOW,
  ...over,
});

describe("the derived state", () => {
  it("is the server's, copied (npm run mutations)", () => {
    const server = path.resolve(import.meta.dirname, "../../../../services/managed-agents/src/actors/org/mutations/work-state.ts");
    expect(readFileSync(path.resolve(import.meta.dirname, "work-state.ts"), "utf8")).toBe(readFileSync(server, "utf8"));
  });

  it("imports nothing, so the client's views and Org's digest can both call it", () => {
    expect(readFileSync(path.resolve(import.meta.dirname, "work-state.ts"), "utf8")).not.toMatch(/^\s*(import|export .* from)\b/m);
  });
});

describe("workState", () => {
  it("gives each state for the fact that makes it", () => {
    expect(workState(facts({ endedAt: NOW - 1 }))).toBe("ended");
    expect(workState(facts({ finishedAt: NOW - 1 }))).toBe("finished");
    expect(workState(facts({ asksForMe: 1 }))).toBe("yours");
    expect(workState(facts({ running: true }))).toBe("working");
    expect(workState(facts({ waiting: true }))).toBe("asleep");
    expect(workState(facts({ hearNextAt: NOW - QUIET_GRACE_MS }))).toBe("quiet");
    expect(workState(facts())).toBe("resting");
  });

  it("tests in order, so an earlier state wins over every later one", () => {
    // Each fact alone gives its state; with every later fact also true, it still does.
    const order: [WorkState, Partial<WorkFacts>][] = [
      ["ended", { endedAt: NOW - 1 }],
      ["finished", { finishedAt: NOW - 1 }],
      ["yours", { asksForMe: 2 }],
      ["working", { running: true }],
      ["asleep", { waiting: true }],
      ["quiet", { hearNextAt: NOW - QUIET_GRACE_MS - 1 }],
    ];
    order.forEach(([state], i) => {
      const later = Object.assign({}, ...order.slice(i).map(([, f]) => f)) as Partial<WorkFacts>;
      expect(workState(facts(later))).toBe(state);
      // And each pair on its own, not only the pile.
      for (const [, f] of order.slice(i + 1)) expect(workState(facts({ ...order[i]![1], ...f }))).toBe(state);
    });
  });

  it("never hides an ask behind activity", () => {
    expect(workState(facts({ asksForMe: 1, running: true }))).toBe("yours");
    expect(workState(facts({ asksForMe: 1, waiting: true, hearNextAt: NOW - QUIET_GRACE_MS }))).toBe("yours");
  });

  it("is quiet from 30 minutes after the promised time, not before", () => {
    expect(QUIET_GRACE_MS).toBe(30 * 60_000);
    expect(workState(facts({ hearNextAt: NOW + 60_000 }))).toBe("resting");
    // Late, not yet quiet: the promised time has passed and the grace has not.
    expect(workState(facts({ hearNextAt: NOW }))).toBe("resting");
    expect(workState(facts({ hearNextAt: NOW - QUIET_GRACE_MS + 1 }))).toBe("resting");
    expect(workState(facts({ hearNextAt: NOW - QUIET_GRACE_MS }))).toBe("quiet");
    expect(workState(facts({ hearNextAt: NOW - QUIET_GRACE_MS - 1 }))).toBe("quiet");
  });

  it("is working or asleep, not quiet, while a turn runs or a wait stands past the promised time", () => {
    const past = NOW - 2 * QUIET_GRACE_MS;
    expect(workState(facts({ running: true, hearNextAt: past }))).toBe("working");
    expect(workState(facts({ waiting: true, hearNextAt: past }))).toBe("asleep");
  });

  it("tests a time against null, so a time of 0 still counts", () => {
    expect(workState(facts({ endedAt: 0 }))).toBe("ended");
    expect(workState(facts({ finishedAt: 0 }))).toBe("finished");
    expect(workState(facts({ hearNextAt: 0 }))).toBe("quiet");
  });
});

describe("partOf", () => {
  it("is area, then work, otherwise helper", () => {
    expect(partOf({ areaSession: true, workSession: false })).toBe("area");
    expect(partOf({ areaSession: false, workSession: true })).toBe("work");
    expect(partOf({ areaSession: false, workSession: false })).toBe("helper");
    expect(partOf({ areaSession: true, workSession: true })).toBe("area");
  });
});

describe("a session that is finished with", () => {
  it("is an open helper while closedAt is null", () => {
    expect(helperOpen(null)).toBe(true);
    expect(helperOpen(NOW)).toBe(false);
    expect(helperOpen("2026-12-17T12:00:00Z")).toBe(false);
  });

  it("is archived by its part: its work ended, it was closed, or its area was archived", () => {
    const none = { workEndedAt: null, closedAt: null, areaArchivedAt: null };
    expect(sessionArchived({ part: "work", ...none })).toBe(false);
    expect(sessionArchived({ part: "work", ...none, workEndedAt: NOW })).toBe(true);
    expect(sessionArchived({ part: "helper", ...none })).toBe(false);
    expect(sessionArchived({ part: "helper", ...none, closedAt: "2026-12-17T12:00:00Z" })).toBe(true);
    expect(sessionArchived({ part: "area", ...none })).toBe(false);
    expect(sessionArchived({ part: "area", ...none, areaArchivedAt: NOW })).toBe(true);
  });

  it("reads only the fact of its own part", () => {
    // A helper of ended work stays open until it is closed; a work's session is not archived by a stray closedAt.
    expect(sessionArchived({ part: "helper", workEndedAt: NOW, closedAt: null, areaArchivedAt: NOW })).toBe(false);
    expect(sessionArchived({ part: "work", workEndedAt: null, closedAt: NOW, areaArchivedAt: NOW })).toBe(false);
    expect(sessionArchived({ part: "area", workEndedAt: NOW, closedAt: NOW, areaArchivedAt: null })).toBe(false);
  });
});
