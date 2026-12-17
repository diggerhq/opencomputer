// The reads of areas and work and `tell` (design 025, sections 8.4 "Reads", 8.8 "Telling", 8.10).

import { describe, expect, it } from "vitest";

import * as reads from "../src/actors/org/area-reads.js";
import { mutate } from "../src/actors/org/feed.js";
import { tell, type SaidFacts } from "../src/actors/org/tell.js";
import type { Sql } from "../src/durable/sql.js";
import { A, B, DAY, HOUR, MIN, T0, agent, area, cs, iso, occurrences, ok, ops, run, turns, withOrg, wk, work } from "./org-areas-kit.js";

const kinds = (rows: { kind: string; id: string }[]) => rows.map((r) => `${r.kind}:${r.id}`);
const helper = (sql: Sql, parent: string, n: number, now = T0): string => ok<{ sid: string }>(run(sql, agent(parent), "session.start", { sid: cs(n), parent, task: `Look at ${n}` }, now)).sid;
const owed = (sql: Sql, sessionId: string) =>
  sql
    .exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'SessionLog.accept' AND grp = ? ORDER BY n", sessionId)
    .map((r) => JSON.parse(r.body) as { id: string; kind: string; body: { input: string; ifBusy: string; said?: unknown }; principal?: { kind: string; session?: string } });

describe("the overview a session's agent reads (8.9, 8.10)", () => {
  it("an area's session reads its area, its work in the screen's order, its helpers and the owner's other areas", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const other = area(sql, A, "Hiring");
      area(sql, B, "Theirs");
      const one = work(sql, A, billing.areaId, 1);
      const two = work(sql, A, billing.areaId, 2, T0 + MIN);
      work(sql, A, other.areaId, 3);
      ok(run(sql, agent(one.sessionId), "work.report", { workId: one.workId, stands: "Totals fixed", next: "Open the pull request", hearNextAt: iso(T0 + 2 * HOUR), wait: null }, T0 + MIN));
      const h = helper(sql, billing.sessionId, 21);

      const o = reads.overview(sql, T0 + 2 * MIN, agent(billing.sessionId))!;
      expect(o.now).toBe(iso(T0 + 2 * MIN));
      expect(o.area).toEqual({ id: billing.areaId, name: "Billing", heldTo: null, sessionId: billing.sessionId });
      // Newest first, as the screen orders it.
      expect(o.work.map((w) => w.id)).toEqual([two.workId, one.workId]);
      expect(o.work[1]).toMatchObject({ id: one.workId, title: "Thing 1", sessionId: one.sessionId, stands: "Totals fixed", next: "Open the pull request", hearNextAt: iso(T0 + 2 * HOUR), wait: null, asks: [], helperCount: 0 });
      expect(o.openWork).toBe(2);
      expect(o.helpers.map((x) => x.id)).toEqual([h]);
      expect(o.areas.map((a) => a.name)).toEqual(expect.arrayContaining(["Hiring"]));
      expect(o.areas.map((a) => a.name)).not.toContain("Billing");
      expect(o.areas.map((a) => a.name)).not.toContain("Theirs");
      // Another of its owner's areas, by name; never another person's.
      expect(reads.overview(sql, T0, agent(billing.sessionId), { area: other.areaId })!.work.map((w) => w.id)).toEqual([wk(3)]);
      const theirs = sql.exec<{ id: string }>("SELECT id FROM area WHERE owner = 'usr_b' AND name = 'Theirs'")[0]!.id;
      expect(reads.overview(sql, T0, agent(billing.sessionId), { area: theirs })).toBeNull();
      // A page of it, and a state.
      expect(reads.overview(sql, T0, agent(billing.sessionId), { limit: 1 })!.work.map((w) => w.id)).toEqual([two.workId]);
      expect(reads.overview(sql, T0, agent(billing.sessionId), { state: "ended" })!.work).toEqual([]);
    }));

  it("a work's session reads its own work with its helpers; a helper its parent and itself; a person their areas", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const one = work(sql, A, billing.areaId, 1);
      work(sql, A, billing.areaId, 2);
      const h = helper(sql, one.sessionId, 22);
      ok(run(sql, agent(one.sessionId), "ask.open", { askId: "ask_0000000000000001", kind: "provide", line: "Which bank?", why: "Two are listed", accepts: "text" }, T0 + MIN));

      const mine = reads.overview(sql, T0 + 2 * MIN, agent(one.sessionId))!;
      expect(mine.work.map((w) => w.id)).toEqual([one.workId]);
      expect(mine.work[0]).toMatchObject({ state: "yours", asks: [{ id: "ask_0000000000000001", line: "Which bank?" }], helperCount: 1, helpers: [{ id: h }] });
      expect(mine.asksOpen).toBe(1);
      expect(mine.areas).toEqual([]);

      const its = reads.overview(sql, T0 + 2 * MIN, agent(h))!;
      expect(its.self).toMatchObject({ id: h });
      expect(its.parent).toMatchObject({ id: one.sessionId });
      expect(its.work.map((w) => w.id)).toEqual([one.workId]);

      const person = reads.overview(sql, T0 + 2 * MIN, A)!;
      expect(person.work.map((w) => w.id).sort()).toEqual([wk(1), wk(2)]);
      expect(person.areas.map((a) => a.name)).toContain("Billing");
      expect(reads.overview(sql, T0, B)!.work).toEqual([]);

      // `work.report` answers the standing in the same shape.
      const out = ok<{ work: Record<string, unknown> }>(run(sql, agent(one.sessionId), "work.report", { workId: one.workId, stands: "Waiting on the bank", next: null, hearNextAt: null, wait: null }, T0 + 3 * MIN));
      expect(out.work).toMatchObject({ id: one.workId, sessionId: one.sessionId, stands: "Waiting on the bank", state: "yours", helperCount: 1 });
    }));
});

describe("the reads (8.4)", () => {
  it("areas, sessions, one session, one piece of work and an area's results, each by reach", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const hiring = area(sql, A, "Hiring");
      const one = work(sql, A, billing.areaId, 1, T0);
      const two = work(sql, A, billing.areaId, 2, T0 + MIN);
      const three = work(sql, A, hiring.areaId, 3, T0 + 2 * MIN);
      const h = helper(sql, one.sessionId, 23, T0 + 3 * MIN);
      ok(run(sql, agent(one.sessionId), "ask.open", { askId: "ask_0000000000000002", kind: "provide", line: "Which bank?", why: "Two are listed", accepts: "text" }, T0 + MIN));

      expect(reads.areas(sql, A).rows.map((r) => (r as unknown as { name: string }).name)).toEqual(expect.arrayContaining(["Billing", "Hiring"]));
      expect(reads.areas(sql, B).rows.map((r) => (r as unknown as { name: string }).name)).not.toContain("Billing");
      expect(kinds(reads.areas(sql, agent(one.sessionId)).rows)).toEqual([`area:${billing.areaId}`]);
      expect(reads.areas(sql, agent(billing.sessionId)).rows.length).toBeGreaterThanOrEqual(2);

      // An area's sessions: its own, its work's and their helpers, with the work and area rows they name.
      const page = reads.sessions(sql, A, { area: billing.areaId })!;
      const got = kinds(page.rows);
      for (const want of [`session:${billing.sessionId}`, `session:${one.sessionId}`, `session:${two.sessionId}`, `session:${h}`, `work:${one.workId}`, `work:${two.workId}`, `area:${billing.areaId}`]) expect(got).toContain(want);
      expect(got).not.toContain(`session:${three.sessionId}`);
      expect(new Set(got).size).toBe(got.length);
      expect(page.next).toBeNull();
      // Pages, newest first.
      const first = reads.sessions(sql, A, { area: billing.areaId, limit: 1 })!;
      expect(first.rows.filter((r) => r.kind === "session").map((r) => r.id)).toContain(h);
      expect(first.next).not.toBeNull();
      const rest = reads.sessions(sql, A, { area: billing.areaId, before: first.next! })!;
      expect(kinds(rest.rows)).not.toContain(`session:${h}`);
      expect(kinds(rest.rows)).toContain(`session:${two.sessionId}`);
      // A work's sessions; another person reads neither.
      expect(kinds(reads.sessions(sql, A, { work: one.workId })!.rows).filter((k) => k.startsWith("session:")).sort()).toEqual([`session:${one.sessionId}`, `session:${h}`].sort());
      expect(reads.sessions(sql, B, { area: billing.areaId })).toBeNull();
      expect(reads.sessions(sql, B, { work: one.workId })).toBeNull();
      expect(reads.sessions(sql, B, {})!.rows).toEqual([]);

      expect(kinds(reads.session(sql, A, h)!.rows)).toEqual(expect.arrayContaining([`session:${h}`, `work:${one.workId}`, `area:${billing.areaId}`, `session:${one.sessionId}`]));
      expect(reads.session(sql, B, h)).toBeNull();

      const it = kinds(reads.item(sql, A, one.workId)!.rows);
      expect(it).toEqual(expect.arrayContaining([`work:${one.workId}`, `area:${billing.areaId}`, `session:${one.sessionId}`, "ask:ask_0000000000000002"]));
      expect(reads.item(sql, B, one.workId)).toBeNull();
      expect(reads.item(sql, agent(three.sessionId), one.workId)).toBeNull();

      expect(reads.results(sql, A, { area: billing.areaId })).toEqual({ rows: [], next: null });
      expect(reads.results(sql, B, { area: billing.areaId })).toBeNull();
    }));

  it("the work a snapshot left out: lapsed, and ended longer ago than a week", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const one = work(sql, A, billing.areaId, 1);
      const two = work(sql, A, billing.areaId, 2);
      const three = work(sql, A, billing.areaId, 3);
      ok(run(sql, A, "work.end", { workId: one.workId, as: "done" }, T0 + HOUR));
      ok(run(sql, A, "work.end", { workId: three.workId, as: "dropped" }, T0 + 9 * DAY));
      sql.exec("UPDATE work SET lapsed_at = ? WHERE id = ?", T0 + 8 * DAY, two.workId);
      const now = T0 + 10 * DAY;
      expect(reads.items(sql, now, A, {})!.rows.filter((r) => r.kind === "work").map((r) => r.id)).toEqual([two.workId, one.workId]);
      expect(reads.items(sql, now, A, { state: "lapsed" })!.rows.filter((r) => r.kind === "work").map((r) => r.id)).toEqual([two.workId]);
      const ended = reads.items(sql, now, A, { state: "ended", area: billing.areaId })!;
      expect(kinds(ended.rows)).toEqual([`work:${one.workId}`, `session:${one.sessionId}`]);
      const first = reads.items(sql, now, A, { limit: 1 })!;
      expect(first.next).not.toBeNull();
      expect(reads.items(sql, now, A, { before: first.next! })!.rows.filter((r) => r.kind === "work").map((r) => r.id)).toEqual([one.workId]);
      expect(reads.items(sql, now, B, {})!.rows).toEqual([]);
      expect(reads.items(sql, now, B, { area: billing.areaId })).toBeNull();
    }));

  it("an area's notes and their revisions, for whoever sees the area", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const one = work(sql, A, billing.areaId, 1);
      expect(reads.notes(sql, A, billing.areaId)).toEqual({ areaId: billing.areaId, rev: 0, text: "", spans: [] });
      ok(run(sql, A, "notes.save", { areaId: billing.areaId, baseRev: 0, text: "Invoices go out on the 1st." }, T0 + MIN));
      const n = reads.notes(sql, agent(billing.sessionId), billing.areaId)!;
      expect(n).toMatchObject({ areaId: billing.areaId, rev: 1, text: "Invoices go out on the 1st." });
      expect(Array.isArray(n.spans)).toBe(true);
      expect(reads.notes(sql, agent(one.sessionId), billing.areaId)).toMatchObject({ rev: 1 });
      expect(reads.notesRevisions(sql, A, billing.areaId)).toEqual([{ areaId: billing.areaId, rev: 1, by: "user:usr_a", at: iso(T0 + MIN), text: "Invoices go out on the 1st." }]);
      expect(reads.notes(sql, B, billing.areaId)).toBeNull();
      expect(reads.notesRevisions(sql, B, billing.areaId)).toBeNull();
    }));

  it("search finds areas and work by their words", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      work(sql, A, billing.areaId, 1, T0, { title: "Fix the invoice totals" });
      expect(kinds(reads.searchAreas(sql, A, "invoice totals", 50))).toEqual([`work:${wk(1)}`]);
      expect(kinds(reads.searchAreas(sql, A, "billing", 50))).toEqual([`area:${billing.areaId}`]);
      expect(reads.searchAreas(sql, B, "billing invoice", 50)).toEqual([]);
    }));
});

describe("the cause of a change (8.8)", () => {
  it("an op carries the turn the logs gave, and the ops of a turn are read by it", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const hiring = area(sql, A, "Hiring");
      const p = agent(billing.sessionId);
      const one = work(sql, p, billing.areaId, 1);
      const turn = "tn_0000000000a1";
      // The person's line was said to the area's session and handed on: the cause is that line, not this turn.
      const reply = mutate(sql, T0 + MIN, p, { name: "work.move", args: { workId: one.workId, areaId: hiring.areaId, why: "It is about hiring" } }, "h1", { cause: { session: billing.sessionId, turn, person: true } });
      expect(reply).toMatchObject({ protocol: 1 });
      const op = sql.exec<{ cause_session: string; cause_turn: string; by: string }>("SELECT cause_session, cause_turn, by FROM op WHERE name = 'work.move'")[0]!;
      expect(op).toEqual({ cause_session: billing.sessionId, cause_turn: turn, by: `agent:${billing.sessionId}` });
      const caused = reads.ops(sql, T0 + 2 * MIN, A, { session: billing.sessionId, turn });
      expect(caused.rows.map((r) => (r as unknown as { name: string }).name)).toEqual(["work.move"]);
      expect(caused.rows[0]).toMatchObject({ kind: "op", cause: { session: billing.sessionId, turn } });
      expect(reads.ops(sql, T0 + 2 * MIN, B, { session: billing.sessionId, turn }).rows).toEqual([]);
      expect(reads.ops(sql, T0 + 2 * MIN, A, { session: billing.sessionId, turn: "tn_0000000000a2" }).rows).toEqual([]);
      // Past what is kept, nothing.
      expect(reads.ops(sql, T0 + 40 * DAY, A, { session: billing.sessionId, turn }).rows).toEqual([]);
      // A turn the log does not have is no cause.
      expect(mutate(sql, T0 + 3 * MIN, agent(hiring.sessionId), { name: "work.rename", args: { workId: one.workId, title: "Renamed" } }, "h2", { cause: null })).toMatchObject({ protocol: 1 });
      expect(sql.exec<{ c: string | null }>("SELECT cause_turn AS c FROM op WHERE name = 'work.rename'")[0]!.c).toBeNull();
    }));

  it("work started from a handed-on line names the person's line as what it is from", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const hiring = area(sql, A, "Hiring");
      const here = { session: hiring.sessionId, turn: "tn_0000000000b1" };
      const origin = { session: billing.sessionId, turn: "tn_0000000000b0" };
      const p = agent(hiring.sessionId);
      // No person behind the turn named: refused.
      expect(run(sql, p, "work.start", { areaId: hiring.areaId, workId: wk(7), brief: "Hire a designer", said: here }, T0, { said: { ...here, person: false } })).toMatchObject({ ok: false, reason: "not_said" });
      ok(run(sql, p, "work.start", { areaId: hiring.areaId, workId: wk(7), brief: "Hire a designer", said: here }, T0, { said: { ...here, person: true, origin } }));
      const start = owed(sql, cs(7)).find((e) => e.kind === "start") ?? null;
      const stored = JSON.parse(sql.exec<{ args: string }>("SELECT args FROM op WHERE name = 'work.start' AND work_id = ?", wk(7))[0]!.args) as { said: unknown };
      expect(stored.said).toEqual(origin);
      expect(start).toBeNull();
      expect(JSON.stringify(sql.exec("SELECT body FROM _owed WHERE grp = ?", cs(7)))).toContain(origin.turn);
    }));
});

describe("tell (8.8)", () => {
  const said = (session: string, more: Partial<SaidFacts> = {}): SaidFacts => ({ session, turn: "tn_0000000000c1", person: true, by: "user:usr_a", input: "Pay the March invoice today.", at: iso(T0), ...more });

  it("resolves an area, a piece of work or a session the caller reaches, and owes the message as a turn", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const hiring = area(sql, A, "Hiring");
      const one = work(sql, A, billing.areaId, 1);
      const two = work(sql, A, billing.areaId, 2);
      const h = helper(sql, one.sessionId, 24);
      const from = agent(billing.sessionId);

      // The area's session to its work: queued behind what it is doing.
      expect(tell(sql, T0 + MIN, from, { id: "m1", to: one.workId, text: "Start with March." }, "tn_00000000t001", null)).toEqual({ ok: true, id: "m1", to: { kind: "work", id: one.workId, name: "Thing 1", sessionId: one.sessionId }, delivery: "queued" });
      const sent = owed(sql, one.sessionId).filter((e) => e.kind === "turn" && e.id === "tn_00000000t001");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toEqual({ input: "Start with March.", ifBusy: "queue" });
      // To another of its owner's areas, by the area's id.
      expect(tell(sql, T0 + MIN, from, { id: "m2", to: hiring.areaId, text: "This is yours." }, "tn_00000000t002", null)).toMatchObject({ ok: true, to: { kind: "area", name: "Hiring", sessionId: hiring.sessionId }, delivery: "queued" });
      // A parent to the helper it started: steered.
      expect(tell(sql, T0 + MIN, agent(one.sessionId), { id: "m3", to: h, text: "Only batch 6." }, "tn_00000000t003", null)).toMatchObject({ ok: true, to: { kind: "session", id: h }, delivery: "delivered" });
      expect(owed(sql, h).find((e) => e.id === "tn_00000000t003")!.body).toMatchObject({ ifBusy: "steer" });
      // A work's session to its area, by the area's id.
      expect(tell(sql, T0 + MIN, agent(one.sessionId), { id: "m4", to: billing.areaId, text: "Done with March." }, "tn_00000000t004", null)).toMatchObject({ ok: true, delivery: "queued" });

      // Out of reach is not there: a sibling work's session, another person's area, a helper past its parent.
      expect(tell(sql, T0, agent(one.sessionId), { id: "m5", to: two.workId, text: "x" }, "tn_00000000t005", null)).toEqual({ ok: false, code: "not_found" });
      expect(tell(sql, T0, agent(h), { id: "m6", to: billing.areaId, text: "x" }, "tn_00000000t006", null)).toEqual({ ok: false, code: "not_found" });
      const theirs = area(sql, B, "Theirs");
      expect(tell(sql, T0, from, { id: "m7", to: theirs.areaId, text: "x" }, "tn_00000000t007", null)).toEqual({ ok: false, code: "not_found" });
      // People do not tell; a tell writes no op.
      expect(tell(sql, T0, A, { id: "m8", to: one.workId, text: "x" }, "tn_00000000t008", null)).toMatchObject({ ok: false, code: "forbidden", reason: "agents_only" });
      expect(ops(sql).filter((o) => o.name.includes("tell"))).toEqual([]);
    }));

  it("an area with no session yet gets one when a session that would reach it tells it", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const { areaId } = ok<{ areaId: string }>(run(sql, A, "area.create", { name: "Travel" }));
      expect(sql.exec<{ s: string | null }>("SELECT session_id AS s FROM area WHERE id = ?", areaId)[0]!.s).toBeNull();
      const r = tell(sql, T0 + MIN, agent(billing.sessionId), { id: "m1", to: areaId, text: "The flights are yours." }, "tn_00000000t011", null);
      expect(r).toMatchObject({ ok: true, to: { kind: "area", name: "Travel" }, delivery: "queued" });
      const made = sql.exec<{ s: string | null }>("SELECT session_id AS s FROM area WHERE id = ?", areaId)[0]!.s!;
      expect(made).toMatch(/^cs_/);
      expect(turns(sql, made).map((t) => t.input)).toEqual(["The flights are yours."]);
    }));

  it("a helper's words wait for its parent's digest, unless it is blocked; a retry delivers once", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const one = work(sql, A, billing.areaId, 1);
      const h = helper(sql, one.sessionId, 25);
      const before = owed(sql, one.sessionId).length;
      for (let i = 0; i < 2; i++) expect(tell(sql, T0 + MIN, agent(h), { id: "m1", to: one.sessionId, text: "Batch 6 has 40 duplicates." }, "tn_00000000t021", null)).toMatchObject({ ok: true, delivery: "digest" });
      expect(owed(sql, one.sessionId).length).toBe(before);
      expect(sql.exec("SELECT from_session, id, to_session, text FROM told")).toEqual([{ from_session: h, id: "m1", to_session: one.sessionId, text: "Batch 6 has 40 duplicates." }]);
      expect(occurrences(sql).filter((k) => k === "session.told")).toHaveLength(1);
      // Blocked: a turn at once, behind what the parent is doing.
      for (let i = 0; i < 2; i++) expect(tell(sql, T0 + 2 * MIN, agent(h), { id: "m2", to: one.sessionId, text: "I cannot go on without the bank's name.", blocking: true }, "tn_00000000t022", null)).toMatchObject({ ok: true, delivery: "queued" });
      const sent = owed(sql, one.sessionId).filter((e) => e.id === "tn_00000000t022");
      // The same entry id both times: the log keeps one.
      expect(new Set(sent.map((e) => e.id)).size).toBe(1);
      expect(sent[0]!.body).toMatchObject({ input: "I cannot go on without the bank's name.", ifBusy: "queue" });
    }));

  it("a hand-on carries the person's words from the log under Org's head, and their line as the cause", async () =>
    withOrg((sql) => {
      const billing = area(sql, A, "Billing");
      const hiring = area(sql, A, "Hiring");
      const from = agent(hiring.sessionId);
      const named = { session: hiring.sessionId, turn: "tn_0000000000c1" };
      const body = { id: "m1", to: billing.areaId, text: "This is about an invoice, so it is yours.", handOn: true, said: named };
      // No person's line behind the turn, a turn the log does not have, or another session's turn: refused.
      expect(tell(sql, T0, from, body, "tn_00000000t031", null)).toMatchObject({ ok: false, code: "refused", reason: "not_said" });
      expect(tell(sql, T0, from, body, "tn_00000000t031", said(hiring.sessionId, { person: false }))).toMatchObject({ ok: false, reason: "not_said" });
      expect(tell(sql, T0, from, { ...body, said: { session: billing.sessionId, turn: named.turn } }, "tn_00000000t031", said(billing.sessionId))).toMatchObject({ ok: false, reason: "not_said" });
      expect(owed(sql, billing.sessionId).filter((e) => e.kind === "turn")).toEqual([]);

      expect(tell(sql, T0 + MIN, from, body, "tn_00000000t031", said(hiring.sessionId))).toMatchObject({ ok: true, to: { kind: "area", name: "Billing" }, delivery: "queued" });
      const sent = owed(sql, billing.sessionId).find((e) => e.id === "tn_00000000t031")!;
      expect(sent.body.said).toEqual(named);
      expect(sent.body.ifBusy).toBe("queue");
      const lines = sent.body.input.split("\n");
      expect(lines[0]).toBe(`Said by the person to "Hiring" at ${iso(T0)}, handed on by "Hiring" (${hiring.sessionId}):`);
      expect(sent.body.input).toMatch(/<(said_[0-9a-f]{8})>\nPay the March invoice today\.\n<\/\1>/);
      expect(lines[lines.length - 1]).toBe("This is about an invoice, so it is yours.");

      // Handed on again: the cause stays the line where the person said it.
      const origin = named;
      const again = { session: billing.sessionId, turn: "tn_0000000000c2" };
      expect(tell(sql, T0 + 2 * MIN, agent(billing.sessionId), { id: "m2", to: hiring.areaId, text: "No, yours.", handOn: true, said: again }, "tn_00000000t032", said(billing.sessionId, { turn: again.turn, origin }))).toMatchObject({ ok: true });
      expect(owed(sql, hiring.sessionId).find((e) => e.id === "tn_00000000t032")!.body.said).toEqual(origin);
    }));
});
