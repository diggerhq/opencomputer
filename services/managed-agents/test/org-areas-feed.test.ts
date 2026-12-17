import { describe, expect, it } from "vitest";
import { feed } from "../src/actors/org/feed.js";
import type { FeedFrame, Row } from "../src/actors/org/contract.js";
import type { Principal } from "../src/auth/principal.js";
import type { Sql } from "../src/durable/sql.js";
import { A, B, DAY, HOUR, MIN, T0, agent, area, cs, iso, ok, run, withOrg, work } from "./org-areas-kit.js";

/** The feed of areas, work and asks (design 025, section 8.5): the rows as sent, and what a snapshot holds. */

const snap = (sql: Sql, p: Principal, now: number): FeedFrame => feed(sql, now, p, {}) as FeedFrame;
const of = (f: FeedFrame, kind: string): (Row & Record<string, unknown>)[] => f.rows.filter((r) => r.kind === kind) as (Row & Record<string, unknown>)[];
const ids = (f: FeedFrame, kind: string): string[] => of(f, kind).map((r) => r.id).sort();

describe("the rows of areas and work", () => {
  it("are sent in the shape the client declares: times as instants, flags as booleans, JSON as values", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      const turn = { session: w.sessionId, turn: "tn_000000000001", person: true };
      ok(run(sql, own, "work.report", { workId: w.workId, aim: "Invoices add up", stands: "Half done", next: "The rest", hearNextAt: iso(T0 + HOUR), wait: { line: "Noon", at: iso(T0 + 2 * HOUR) } }, T0 + MIN));
      ok(run(sql, own, "ask.open", { askId: "ask_0001", kind: "choose", line: "Up or even?", why: "They differ", options: [{ id: "up", label: "Up" }, { id: "even", label: "Even" }], recommend: "up" }, T0 + MIN));
      ok(run(sql, own, "work.decided", { workId: w.workId, line: "Round half up", why: "The ledger does" }, T0 + MIN, { cause: turn }));
      ok(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "Check" }, T0 + MIN));
      ok(run(sql, A, "notes.save", { areaId, baseRev: 0, text: "A line.", spans: [{ from: 0, to: 1, by: "user:usr_a" }] }, T0 + MIN));
      ok(run(sql, A, "seen.set", { subject: areaId }, T0 + MIN));
      const f = snap(sql, A, T0 + 2 * MIN);

      expect(of(f, "area")).toEqual([
        { kind: "area", id: areaId, version: expect.any(Number), owner: "usr_a", name: "Billing", nameBy: "user:usr_a", heldTo: null, heldBy: null, instructions: "", sessionId: areaSession, isDefault: false, archivedAt: null, createdAt: iso(T0) },
      ]);
      expect(of(f, "work")).toEqual([
        {
          kind: "work", id: w.workId, version: expect.any(Number), areaId, placedBy: "user:usr_a", sessionId: w.sessionId, title: "Thing 1", titleBy: "user:usr_a",
          aim: "Invoices add up", stands: "Half done", next: "The rest", hearNextAt: iso(T0 + HOUR), waitAt: iso(T0 + 2 * HOUR), wait: { line: "Noon", at: iso(T0 + 2 * HOUR) },
          stateAt: iso(T0 + MIN), finishedAt: null, finishLine: null, finishResult: null, endedAt: null, endedAs: null, keep: false, lapsedAt: null,
          position: expect.any(Number), createdAt: iso(T0), createdBy: "user:usr_a",
        },
      ]);
      expect(of(f, "ask")).toEqual([
        {
          kind: "ask", id: "ask_0001", version: expect.any(Number), workId: w.workId, areaId: null, sessionId: w.sessionId, forMember: "usr_a", by: `agent:${w.sessionId}`, source: "agent",
          type: "choose", cause: null, causeKey: null, line: "Up or even?", why: "They differ", options: [{ id: "up", label: "Up" }, { id: "even", label: "Even" }], accepts: null, recommend: "up",
          state: "open", answer: null, answeredBy: null, voidReason: null, openedAt: iso(T0 + MIN), closedAt: null,
        },
      ]);
      expect(of(f, "notes")).toEqual([{ kind: "notes", id: areaId, version: expect.any(Number), areaId, rev: 1, text: "A line.", spans: [{ from: 0, to: 1, by: "user:usr_a" }] }]);
      expect(of(f, "seen").find((r) => r.id === areaId)).toEqual({ kind: "seen", id: areaId, version: expect.any(Number), member: "usr_a", subject: areaId, at: iso(T0 + MIN), prevAt: null });

      // An op names the work and the area it was about, the turn that caused it as one value, and the agent's reason.
      const decided = of(f, "op").find((o) => o.name === "work.decided")!;
      expect(decided).toMatchObject({ workId: w.workId, areaId, cause: { session: w.sessionId, turn: "tn_000000000001" }, causeAsk: null, why: "The ledger does", by: `agent:${w.sessionId}` });
      expect(decided).not.toHaveProperty("causeSession");
      expect(of(f, "op").find((o) => o.name === "work.start")).toMatchObject({ cause: null, workId: w.workId });

      // A session says its part, its work, who started it, and whether it is put away.
      const sessions = Object.fromEntries(of(f, "session").map((s) => [s.id, s]));
      expect(sessions[areaSession]).toMatchObject({ part: "area", workId: null, parentSession: null, closedAt: null, archived: false, title: "Billing" });
      expect(sessions[w.sessionId]).toMatchObject({ part: "work", workId: w.workId, parentSession: null, closedAt: null, archived: false });
      expect(sessions[cs(50)]).toMatchObject({ part: "helper", workId: w.workId, parentSession: w.sessionId, closedAt: null, archived: false });

      // Another member reads none of it.
      const other = snap(sql, B, T0 + 2 * MIN);
      for (const kind of ["area", "work", "ask", "notes", "seen", "op", "session"]) expect(of(other, kind), kind).toEqual([]);
    });
  });

  it("a session is put away when its work has ended, a helper when it is closed, an area's when the area is archived", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      ok(run(sql, agent(w.sessionId), "session.start", { sid: cs(50), parent: w.sessionId, task: "Check" }));
      ok(run(sql, agent(w.sessionId), "session.start", { sid: cs(51), parent: w.sessionId, task: "Other" }));
      ok(run(sql, agent(w.sessionId), "session.stop", { sid: cs(50) }, T0 + MIN));
      let sessions = Object.fromEntries(of(snap(sql, A, T0 + 2 * MIN), "session").map((s) => [s.id, s]));
      expect(sessions[cs(50)]).toMatchObject({ archived: true, closedAt: iso(T0 + MIN) });
      expect(sessions[cs(51)]).toMatchObject({ archived: false });
      const before = snap(sql, A, T0 + 2 * MIN).to;
      ok(run(sql, A, "work.end", { workId: w.workId, as: "done" }, T0 + 3 * MIN));
      // The end reaches a connected client as a change of the work, its session and its helper.
      const delta = feed(sql, T0 + 3 * MIN, A, { after: before }) as FeedFrame;
      expect(ids(delta, "work")).toEqual([w.workId]);
      expect(Object.fromEntries(of(delta, "session").map((s) => [s.id, s.archived]))).toMatchObject({ [w.sessionId]: true, [cs(51)]: true });
      ok(run(sql, A, "area.archive", { areaId }, T0 + 4 * MIN));
      sessions = Object.fromEntries(of(snap(sql, A, T0 + 5 * MIN), "session").map((s) => [s.id, s]));
      expect(sessions[areaSession]).toMatchObject({ archived: true });
    });
  });
});

describe("what a snapshot holds", () => {
  it("leaves out lapsed work and work ended more than seven days ago, with what hangs from it, and counts it by area", async () => {
    await withOrg((sql) => {
      const one = area(sql, A, "Billing");
      const two = area(sql, A, "Refunds");
      const open = work(sql, A, one.areaId, 1);
      const recent = work(sql, A, one.areaId, 2);
      const old = work(sql, A, one.areaId, 3);
      const lapsed = work(sql, A, two.areaId, 4);
      const oldToo = work(sql, A, two.areaId, 5);
      for (const w of [open, old, lapsed]) {
        ok(run(sql, agent(w.sessionId), "ask.open", { askId: `ask_${w.workId.slice(-4)}`, kind: "provide", line: "Which?", why: "Two" }));
        ok(run(sql, agent(w.sessionId), "result.add", { resultId: `res_${w.workId.slice(-4)}`, sid: w.sessionId, kind: "page", ref: "p", title: "P" }));
        ok(run(sql, agent(w.sessionId), "session.start", { sid: cs(Number(w.workId.slice(-2)) + 50), parent: w.sessionId, task: "Help" }));
      }
      ok(run(sql, A, "work.end", { workId: old.workId, as: "done" }, T0 + HOUR));
      ok(run(sql, A, "work.end", { workId: oldToo.workId, as: "dropped" }, T0 + HOUR));
      ok(run(sql, A, "work.end", { workId: recent.workId, as: "done" }, T0 + 5 * DAY));
      sql.exec("UPDATE work SET lapsed_at = ? WHERE id = ?", T0 + 6 * DAY, lapsed.workId);
      // An area's own ask, closed long ago and closed lately.
      ok(run(sql, agent(one.sessionId), "ask.open", { askId: "ask_a001", kind: "provide", line: "Old", why: "w" }));
      ok(run(sql, A, "ask.answer", { askId: "ask_a001", answer: { text: "x" } }, T0 + HOUR));
      ok(run(sql, agent(one.sessionId), "ask.open", { askId: "ask_a002", kind: "provide", line: "New", why: "w" }));
      ok(run(sql, A, "ask.answer", { askId: "ask_a002", answer: { text: "x" } }, T0 + 5 * DAY));

      const now = T0 + 8 * DAY;
      const f = snap(sql, A, now);
      expect(ids(f, "area")).toHaveLength(2);
      expect(ids(f, "work")).toEqual([open.workId, recent.workId]);
      expect(f.counts).toMatchObject({ lapsed: { [two.areaId]: 1 }, ended: { [one.areaId]: 1, [two.areaId]: 1 } });
      // Sessions: the areas', and those of work that is in; a helper of work left out goes with it.
      expect(ids(f, "session")).toEqual([one.sessionId, two.sessionId, open.sessionId, recent.sessionId, cs(51)].sort());
      // An ask: open, or closed within seven days; and its work is in the snapshot. The ask of ended work was withdrawn with it; the lapsed work's is open and left out.
      expect(ids(f, "ask")).toEqual(["ask_0001", "ask_a002"]);
      expect(ids(f, "result")).toEqual(["res_0001"]);
      expect(ids(f, "seen").length).toBeGreaterThan(0);

      // Read in pages or changed since, a row left out is still sent: deltas are not filtered.
      const before = f.to;
      ok(run(sql, A, "work.keep", { workId: old.workId, keep: true }, now));
      const delta = feed(sql, now, A, { after: before }) as FeedFrame;
      expect(ids(delta, "work")).toEqual([old.workId]);
    });
  });

  it("holds a day of ops, and a decision not undone for seven; a helper closed more than a day ago is left out", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      const kept = ok<{ op: string }>(run(sql, own, "work.decided", { workId: w.workId, line: "Kept", why: "w" }));
      const undone = ok<{ op: string }>(run(sql, own, "work.decided", { workId: w.workId, line: "Questioned", why: "w" }));
      ok(run(sql, A, "undo", { opId: undone.op }));
      ok(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "Closed long ago" }));
      ok(run(sql, own, "session.start", { sid: cs(51), parent: w.sessionId, task: "Closed lately" }));
      ok(run(sql, own, "session.stop", { sid: cs(50) }, T0 + HOUR));
      ok(run(sql, own, "session.stop", { sid: cs(51) }, T0 + 2 * DAY));
      const late = ok<{ op: string }>(run(sql, A, "work.rename", { workId: w.workId, title: "Lately" }, T0 + 2 * DAY + HOUR));

      const f = snap(sql, A, T0 + 2 * DAY + 2 * HOUR);
      const names = of(f, "op").map((o) => o.id);
      expect(names).toContain(kept.op);
      expect(names).toContain(late.op);
      expect(names).not.toContain(undone.op);
      expect(of(f, "op").every((o) => o.name === "work.decided" || Date.parse(String(o.at)) > T0 + DAY + 2 * HOUR)).toBe(true);
      expect(ids(f, "session")).toContain(cs(51));
      expect(ids(f, "session")).not.toContain(cs(50));
      // After seven days the decision has left the snapshot too.
      expect(of(snap(sql, A, T0 + 8 * DAY), "op").map((o) => o.id)).not.toContain(kept.op);
    });
  });
});
