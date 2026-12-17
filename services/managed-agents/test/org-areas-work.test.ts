import { describe, expect, it } from "vitest";
import { acceptPull } from "../src/actors/org/work.js";
import { A, B, DAY, HOUR, MIN, PLATFORM, T0, agent, area, cs, iso, occurrences, ok, ops, row, run, turns, withOrg, wk, work } from "./org-areas-kit.js";

/** The mutations of areas and work (design 025, section 8.4): who may, what is refused, what is written, and what undo gives back. */

describe("an area", () => {
  it("is made by a member, named and held to a line; its session is made on first use", async () => {
    await withOrg((sql) => {
      const made = ok<{ areaId: string; op: string }>(run(sql, A, "area.create", { name: " Billing ", heldTo: "Nothing ships without a test" }));
      expect(row(sql, "area", made.areaId)).toMatchObject({ owner: "usr_a", name: "Billing", name_by: "user:usr_a", held_to: "Nothing ships without a test", held_by: "user:usr_a", session_id: null, is_default: 0, audience: "member:usr_a" });
      // Not an agent's or the platform's to make, and its name is 1 to 80 characters.
      expect(run(sql, agent(cs(9)), "area.create", { name: "X" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "area.create", { name: " " })).toMatchObject({ ok: false, code: "invalid_request", reason: "name" });
      expect(run(sql, A, "area.create", { name: "x".repeat(81) })).toMatchObject({ ok: false, code: "invalid_request", reason: "name" });
      // Another member does not see it.
      expect(run(sql, B, "area.rename", { areaId: made.areaId, name: "Mine" })).toMatchObject({ ok: false, code: "not_found" });

      const opened = ok<{ sessionId: string; created: boolean }>(run(sql, A, "area.open", { areaId: made.areaId }));
      expect(opened.created).toBe(true);
      expect(row(sql, "area", made.areaId)).toMatchObject({ session_id: opened.sessionId });
      expect(row(sql, "session", opened.sessionId)).toMatchObject({ owner: "usr_a", title: "Billing", audience: "member:usr_a", writers: '["user:usr_a"]', work_id: null, parent_session: null });
      expect(sql.exec("SELECT 1 FROM place WHERE session_id = ?", opened.sessionId)).toEqual([]);
      expect(ok(run(sql, A, "area.open", { areaId: made.areaId }))).toEqual({ sessionId: opened.sessionId, created: false });
    });
  });

  it("is renamed and held by its session until a person has set the field", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId } = area(sql, A, "Billing");
      const own = agent(sessionId);
      // A person named it: the agent may not. Nobody has set what it is held to: the agent may.
      expect(run(sql, own, "area.rename", { areaId, name: "Invoices" })).toMatchObject({ ok: false, code: "refused", reason: "user_set" });
      ok(run(sql, own, "area.hold", { areaId, heldTo: "Green before merge" }));
      expect(row(sql, "area", areaId)).toMatchObject({ held_to: "Green before merge", held_by: `agent:${sessionId}` });
      ok(run(sql, A, "area.hold", { areaId, heldTo: "Reviewed before merge" }));
      expect(run(sql, own, "area.hold", { areaId, heldTo: "Anything" })).toMatchObject({ ok: false, reason: "user_set" });
      // A rename renames its session, and undo gives the name back.
      const { op } = ok<{ op: string }>(run(sql, A, "area.rename", { areaId, name: "Invoices" }));
      expect(row(sql, "session", sessionId)).toMatchObject({ title: "Invoices" });
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, "area", areaId)).toMatchObject({ name: "Billing" });
    });
  });

  it("is archived only with no open work, never the default one, and restored", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      expect(run(sql, A, "area.archive", { areaId })).toMatchObject({ ok: false, code: "refused", reason: "open_work", work: [w.workId] });
      ok(run(sql, A, "work.end", { workId: w.workId, as: "done" }));
      const { op } = ok<{ op: string }>(run(sql, A, "area.archive", { areaId }, T0 + MIN));
      expect(row(sql, "area", areaId)).toMatchObject({ archived_at: T0 + MIN });
      // Nothing starts in an archived area.
      expect(run(sql, A, "work.start", { areaId, brief: "More" })).toMatchObject({ ok: false, code: "refused", reason: "archived" });
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, "area", areaId)).toMatchObject({ archived_at: null });
      ok(run(sql, A, "area.archive", { areaId }));
      ok(run(sql, A, "area.restore", { areaId }));
      expect(row(sql, "area", areaId)).toMatchObject({ archived_at: null });
      const general = sql.exec<{ id: string }>("SELECT id FROM area WHERE owner = 'usr_a' AND is_default = 1");
      expect(general).toEqual([]);
      const first = work(sql, A, undefined, 2);
      const home = row<{ area_id: string }>(sql, "work", first.workId).area_id;
      expect(row(sql, "area", home)).toMatchObject({ name: "General", is_default: 1 });
      ok(run(sql, A, "work.end", { workId: first.workId, as: "dropped" }));
      expect(run(sql, A, "area.archive", { areaId: home })).toMatchObject({ ok: false, code: "refused", reason: "default" });
    });
  });

  it("made with work moves that work into it, and its undo archives it and moves the work back", async () => {
    await withOrg((sql) => {
      const from = area(sql, A, "Billing");
      const w = work(sql, A, from.areaId, 1);
      const made = ok<{ areaId: string; op: string }>(run(sql, A, "area.create", { name: "Refunds", work: [w.workId] }));
      expect(row(sql, "work", w.workId)).toMatchObject({ area_id: made.areaId, placed_by: "user:usr_a" });
      ok(run(sql, A, "undo", { opId: made.op }, T0 + MIN));
      expect(row(sql, "work", w.workId)).toMatchObject({ area_id: from.areaId });
      expect(row(sql, "area", made.areaId)).toMatchObject({ archived_at: T0 + MIN });
    });
  });
});

describe("work.start", () => {
  it("makes the work and its session, owes the first turn, and places new work first", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const out = ok<{ workId: string; sessionId: string; title: string; op: string }>(run(sql, A, "work.start", { areaId, workId: wk(1), brief: "Fix the invoice totals", why: "Reported twice" }));
      expect(out).toMatchObject({ workId: wk(1), sessionId: cs(1), title: "Fix the invoice totals" });
      expect(row(sql, "work", wk(1))).toMatchObject({ area_id: areaId, session_id: cs(1), placed_by: "user:usr_a", title: null, created_by: "user:usr_a", ended_at: null, finished_at: null });
      expect(row(sql, "session", cs(1))).toMatchObject({ owner: "usr_a", work_id: wk(1), parent_session: null });
      expect(sql.exec("SELECT 1 FROM place WHERE session_id = ?", cs(1))).toEqual([]);
      expect(turns(sql, cs(1))).toEqual([{ input: "Fix the invoice totals", by: "user:usr_a" }]);
      expect(sql.exec("SELECT call FROM _owed WHERE grp = ? AND call = 'Computer.start'", cs(1))).toHaveLength(1);
      expect(sql.exec("SELECT member, subject FROM seen")).toEqual([{ member: "usr_a", subject: wk(1) }]);
      expect(ops(sql).at(-1)).toMatchObject({ name: "work.start", by: "user:usr_a", work_id: wk(1), area_id: areaId, why: "Reported twice" });
      expect(occurrences(sql)).toContain("work.started");
      const second = work(sql, A, areaId, 2);
      const order = sql.exec<{ id: string }>("SELECT id FROM work WHERE area_id = ? ORDER BY position", areaId).map((r) => r.id);
      expect(order).toEqual([second.workId, wk(1)]);
      // The same id again is taken; an id that is not a work id, a brief that is empty: invalid.
      expect(run(sql, A, "work.start", { areaId, workId: wk(1), brief: "Again" })).toMatchObject({ ok: false, code: "taken" });
      expect(run(sql, A, "work.start", { areaId, workId: "wk_nope", brief: "x" })).toMatchObject({ ok: false, code: "invalid_request", reason: "workId" });
      expect(run(sql, A, "work.start", { areaId, brief: "  " })).toMatchObject({ ok: false, code: "invalid_request", reason: "brief" });
      expect(run(sql, A, "work.start", { areaId, brief: "x", title: "t".repeat(121) })).toMatchObject({ ok: false, code: "invalid_request", reason: "title" });
      // Its undo ends it as dropped.
      ok(run(sql, A, "undo", { opId: out.op }, T0 + MIN));
      expect(row(sql, "work", wk(1))).toMatchObject({ ended_at: T0 + MIN, ended_as: "dropped" });
    });
  });

  it("is the owner's and the area's own session's; nobody else's", async () => {
    await withOrg((sql) => {
      const mine = area(sql, A, "Billing");
      const w = work(sql, A, mine.areaId, 1);
      expect(run(sql, B, "work.start", { areaId: mine.areaId, brief: "x" })).toMatchObject({ ok: false, code: "not_found" });
      // A work's session does not start work; the area's session does, and a person did not place it.
      expect(run(sql, agent(w.sessionId), "work.start", { areaId: mine.areaId, brief: "x" })).toMatchObject({ ok: false, code: "not_found" });
      const out = ok<{ workId: string }>(run(sql, agent(mine.sessionId), "work.start", { areaId: mine.areaId, workId: wk(2), brief: "Reconcile March" }));
      expect(row(sql, "work", out.workId)).toMatchObject({ placed_by: null, created_by: `agent:${mine.sessionId}` });
      expect(turns(sql, cs(2))).toEqual([{ input: "Reconcile March", by: `agent:${mine.sessionId}` }]);
      expect(run(sql, agent(mine.sessionId), "work.start", { brief: "No area" })).toMatchObject({ ok: false, code: "invalid_request", reason: "areaId" });
    });
  });

  it("refuses the twenty-first piece of work in a day that nobody asked for, and never one a person caused", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId } = area(sql, A, "Billing");
      const own = agent(sessionId);
      for (let n = 1; n <= 20; n += 1) ok(run(sql, own, "work.start", { areaId, workId: wk(n), brief: `Thing ${n}` }, T0 + n));
      const refused = run(sql, own, "work.start", { areaId, workId: wk(21), brief: "One more" }, T0 + HOUR);
      expect(refused).toMatchObject({ ok: false, code: "refused", reason: "too_much_work" });
      expect((refused as unknown as { message: string }).message).toMatch(/^This area has started 20 pieces of work in a day that nobody asked for\./);
      // Made in a person's turn, or handing on what a person said in a turn the edge found to be theirs: not counted, not refused.
      const turn = { session: sessionId, turn: "tn_000000000001", person: true };
      ok(run(sql, own, "work.start", { areaId, workId: wk(21), brief: "Asked for" }, T0 + HOUR, { cause: turn }));
      ok(run(sql, own, "work.start", { areaId, workId: wk(22), brief: "Said", said: { session: sessionId, turn: "tn_000000000001" } }, T0 + HOUR, { said: turn }));
      // The runner's older spelling of `said` is read the same.
      ok(run(sql, own, "work.start", { areaId, workId: wk(23), brief: "Said", said: { sid: sessionId, turnId: "tn_000000000001" } }, T0 + HOUR, { said: turn }));
      // A `said` the edge found no person's turn behind is refused, whatever the count.
      expect(run(sql, own, "work.start", { areaId, workId: wk(24), brief: "Said", said: { session: sessionId, turn: "tn_000000000002" } }, T0 + HOUR, { said: { ...turn, person: false, turn: "tn_000000000002" } })).toMatchObject({ ok: false, code: "refused", reason: "not_said" });
      expect(run(sql, own, "work.start", { areaId, workId: wk(24), brief: "Said", said: { session: sessionId, turn: "tn_000000000002" } }, T0 + HOUR)).toMatchObject({ ok: false, reason: "not_said" });
      // Ended work is not counted, and neither is a start of more than a day ago.
      ok(run(sql, A, "work.end", { workId: wk(1), as: "dropped" }, T0 + HOUR));
      ok(run(sql, own, "work.start", { areaId, workId: wk(24), brief: "Room again" }, T0 + HOUR));
      expect(run(sql, own, "work.start", { areaId, workId: wk(25), brief: "Full again" }, T0 + HOUR)).toMatchObject({ ok: false, reason: "too_much_work" });
      ok(run(sql, own, "work.start", { areaId, workId: wk(25), brief: "Tomorrow" }, T0 + DAY + HOUR + 1));
    });
  });
});

describe("work.report", () => {
  it("is its own session's, sets the standing, and looks at a wait on an event again in a week", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const other = work(sql, A, areaId, 2);
      const own = agent(w.sessionId);
      const body = { workId: w.workId, stands: "Totals fixed; tests running", next: "Open the pull request", hearNextAt: iso(T0 + 2 * HOUR), wait: null };
      for (const p of [A, agent(areaSession), agent(other.sessionId)]) expect(run(sql, p, "work.report", body)).toMatchObject({ ok: false, code: "not_found" });
      const out = ok<{ work: Record<string, unknown>; cleared: string[] }>(run(sql, own, "work.report", { ...body, aim: "Invoices add up" }, T0 + MIN));
      expect(out.cleared).toEqual([]);
      expect(row(sql, "work", w.workId)).toMatchObject({ aim: "Invoices add up", stands: "Totals fixed; tests running", next: "Open the pull request", hear_next_at: T0 + 2 * HOUR, wait: null, wait_at: null, state_at: T0 + MIN });
      // A report writes no op; it is an occurrence.
      expect(ops(sql).filter((o) => o.name === "work.report")).toEqual([]);
      expect(occurrences(sql)).toContain("work.reported");

      // `next` may be null; the aim stays when it is not sent.
      ok(run(sql, own, "work.report", { ...body, next: null, hearNextAt: null, wait: { line: "The other work to finish", on: { work: other.workId } } }, T0 + 2 * MIN));
      expect(row(sql, "work", w.workId)).toMatchObject({ aim: "Invoices add up", next: null, hear_next_at: null, wait_at: T0 + 2 * MIN + 7 * DAY });
      expect(JSON.parse(row<{ wait: string }>(sql, "work", w.workId).wait)).toEqual({ line: "The other work to finish", on: { work: other.workId } });

      const bad: [Record<string, unknown>, string][] = [
        [{ stands: "" }, "stands"],
        [{ stands: "x".repeat(201) }, "stands"],
        [{ next: "x".repeat(201) }, "next"],
        [{ hearNextAt: iso(T0 - MIN) }, "hearNextAt"],
        [{ hearNextAt: iso(T0 + 31 * DAY) }, "hearNextAt"],
        [{ hearNextAt: "soon" }, "hearNextAt"],
        [{ wait: { line: "Something" } }, "wait"],
        [{ wait: { line: "Later", at: iso(T0 + 31 * DAY) } }, "wait.at"],
        [{ wait: { line: "A thing nobody sees", on: { work: wk(99) } } }, "wait.on"],
        [{ wait: { line: "A result", on: { result: "res_none" } } }, "wait.on"],
      ];
      for (const [change, reason] of bad) expect(run(sql, own, "work.report", { ...body, ...change }), reason).toMatchObject({ ok: false, code: "invalid_request", reason });

      // What it waited on happens: the wait is cleared and its session is told, once.
      ok(run(sql, agent(other.sessionId), "work.finish", { workId: other.workId, line: "Done" }, T0 + 3 * MIN));
      expect(row(sql, "work", w.workId)).toMatchObject({ wait: null, wait_at: null });
      expect(turns(sql, w.sessionId).at(-1)).toEqual({ input: "What you were waiting for has happened: The other work to finish.", by: "platform" });
      expect(occurrences(sql)).toContain("work.waited");
    });
  });

  it("is refused on finished and on ended work", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      const body = { workId: w.workId, stands: "s", next: null, hearNextAt: null, wait: null };
      ok(run(sql, own, "work.finish", { workId: w.workId, line: "Shipped" }));
      expect(run(sql, own, "work.report", body)).toMatchObject({ ok: false, code: "refused", reason: "finished" });
      ok(run(sql, A, "work.end", { workId: w.workId, as: "done" }));
      expect(run(sql, own, "work.report", body)).toMatchObject({ ok: false, code: "refused", reason: "ended" });
    });
  });
});

describe("finishing, ending and reopening", () => {
  it("work.finish is its session's, refused with asks open, and clears what it was going to do", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      ok(run(sql, own, "work.report", { workId: w.workId, stands: "s", next: "n", hearNextAt: iso(T0 + HOUR), wait: { line: "Noon", at: iso(T0 + 3 * HOUR) } }));
      ok(run(sql, own, "ask.open", { askId: "ask_0001", kind: "provide", line: "Which account?", why: "Two match" }));
      expect(run(sql, A, "work.finish", { workId: w.workId, line: "Done" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, own, "work.finish", { workId: w.workId, line: "" })).toMatchObject({ ok: false, code: "invalid_request", reason: "line" });
      expect(run(sql, own, "work.finish", { workId: w.workId, line: "Done" })).toMatchObject({ ok: false, code: "refused", reason: "open_asks", asks: ["ask_0001"] });
      ok(run(sql, own, "ask.withdraw", { askId: "ask_0001", why: "Found it" }));
      expect(run(sql, own, "work.finish", { workId: w.workId, line: "Done", result: "res_none" })).toMatchObject({ ok: false, code: "invalid_request", reason: "result" });
      ok(run(sql, own, "result.add", { resultId: "res_0001", sid: w.sessionId, kind: "page", ref: "pages/report", title: "Report" }));
      const { op } = ok<{ op: string }>(run(sql, own, "work.finish", { workId: w.workId, line: "Totals add up", result: "res_0001" }, T0 + MIN));
      expect(row(sql, "work", w.workId)).toMatchObject({ finished_at: T0 + MIN, finish_line: "Totals add up", finish_result: "res_0001", next: null, hear_next_at: null, wait: null, wait_at: null, ended_at: null });
      expect(run(sql, own, "work.finish", { workId: w.workId, line: "Again" })).toMatchObject({ ok: false, code: "refused", reason: "finished" });
      // A writer takes the finish back.
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, "work", w.workId)).toMatchObject({ finished_at: null, finish_line: null, next: "n", hear_next_at: T0 + HOUR });
    });
  });

  it("work.end is a person's, withdraws its open asks and closes its helpers, and its undo gives them back", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      ok(run(sql, own, "ask.open", { askId: "ask_0001", kind: "provide", line: "Which account?", why: "Two match" }));
      ok(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "Check the ledger" }));
      // Never an agent: not its own session, not the area's.
      for (const p of [own, agent(areaSession)]) expect(run(sql, p, "work.end", { workId: w.workId, as: "done" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, B, "work.end", { workId: w.workId, as: "done" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "work.end", { workId: w.workId, as: "over" })).toMatchObject({ ok: false, code: "invalid_request", reason: "as" });
      const { op } = ok<{ op: string }>(run(sql, A, "work.end", { workId: w.workId, as: "dropped", line: "Not needed" }, T0 + MIN));
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: T0 + MIN, ended_as: "dropped", finish_line: "Not needed" });
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ state: "withdrawn", closed_at: T0 + MIN });
      expect(row(sql, "session", cs(50))).toMatchObject({ closed_at: T0 + MIN });
      expect(run(sql, A, "work.end", { workId: w.workId, as: "done" })).toMatchObject({ ok: false, code: "refused", reason: "ended" });
      expect(run(sql, own, "work.decided", { workId: w.workId, line: "l", why: "w" })).toMatchObject({ ok: false, code: "refused", reason: "ended" });
      expect(run(sql, own, "session.start", { parent: w.sessionId, task: "More" })).toMatchObject({ ok: false, code: "refused", reason: "ended" });
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: null, ended_as: null });
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ state: "open", closed_at: null });
    });
  });

  it("work.reopen opens what is closed; `undo` takes back only the end", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      expect(run(sql, A, "work.reopen", { workId: w.workId })).toMatchObject({ ok: false, code: "refused", reason: "not_closed" });
      ok(run(sql, own, "work.finish", { workId: w.workId, line: "Shipped" }));
      expect(run(sql, A, "work.reopen", { workId: w.workId, undo: true })).toMatchObject({ ok: false, code: "refused", reason: "not_closed" });
      ok(run(sql, A, "work.end", { workId: w.workId, as: "done" }));
      expect(run(sql, own, "work.reopen", { workId: w.workId })).toMatchObject({ ok: false, code: "not_found" });
      ok(run(sql, A, "work.reopen", { workId: w.workId, undo: true }));
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: null, ended_as: null, finish_line: "Shipped" });
      expect(row<{ finished_at: number | null }>(sql, "work", w.workId).finished_at).not.toBeNull();
      ok(run(sql, A, "work.reopen", { workId: w.workId }));
      expect(row(sql, "work", w.workId)).toMatchObject({ finished_at: null, finish_line: null });
      // Reopened in an archived area, it goes to its owner's default one.
      ok(run(sql, A, "work.end", { workId: w.workId, as: "done" }));
      ok(run(sql, A, "area.archive", { areaId }));
      const out = ok<{ areaId: string }>(run(sql, A, "work.reopen", { workId: w.workId }));
      expect(row(sql, "area", out.areaId)).toMatchObject({ is_default: 1, name: "General" });
      expect(row(sql, "work", w.workId)).toMatchObject({ area_id: out.areaId, ended_at: null });
    });
  });

  it("rule:pr-merged ends work as done when none of its pull requests is left unmerged", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      const added = ok<{ resultId: string; op: string }>(run(sql, own, "result.add", { resultId: "res_0001", sid: w.sessionId, kind: "pr", ref: "https://github.com/o/r/pull/1", title: "One" }));
      ok(run(sql, own, "result.add", { resultId: "res_0002", sid: w.sessionId, kind: "pr", ref: "https://github.com/o/r/pull/2", title: "Two" }));
      // A result of work is a line of it, which nothing undoes.
      expect(ops(sql).filter((o) => o.name === "result.add")).toMatchObject([{ work_id: w.workId, area_id: areaId, inverse: null }, { work_id: w.workId }]);
      expect(run(sql, A, "undo", { opId: added.op })).toMatchObject({ ok: false, code: "refused", reason: "no_inverse" });
      acceptPull(sql, T0 + MIN, { url: "https://github.com/o/r/pull/1", state: "merged", checks: null, title: "One", at: T0 + MIN });
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: null });
      acceptPull(sql, T0 + 2 * MIN, { url: "https://github.com/o/r/pull/2", state: "merged", checks: null, title: "Two", at: T0 + 2 * MIN });
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: T0 + 2 * MIN, ended_as: "done" });
      expect(ops(sql).at(-1)).toMatchObject({ name: "work.end", by: "rule:pr-merged", work_id: w.workId });
    });
  });
});

describe("moving, naming and ordering work", () => {
  it("work.move is the owner's between their areas, and an agent's only for work no person placed and nothing marks", async () => {
    await withOrg((sql) => {
      const one = area(sql, A, "Billing");
      const two = area(sql, A, "Refunds");
      const theirs = area(sql, B, "Theirs");
      const placed = work(sql, A, one.areaId, 1);
      const started = ok<{ workId: string; sessionId: string }>(run(sql, agent(one.sessionId), "work.start", { areaId: one.areaId, workId: wk(2), brief: "Its own" }));
      // Another owner's area is not found; an archived one is refused.
      expect(run(sql, A, "work.move", { workId: placed.workId, areaId: theirs.areaId })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, B, "work.move", { workId: placed.workId, areaId: theirs.areaId })).toMatchObject({ ok: false, code: "not_found" });
      // A person placed it: no agent moves it.
      for (const p of [agent(placed.sessionId), agent(one.sessionId)]) expect(run(sql, p, "work.move", { workId: placed.workId, areaId: two.areaId })).toMatchObject({ ok: false, code: "refused", reason: "user_set" });
      // The other area's session is not the session of the area it is in.
      expect(run(sql, agent(two.sessionId), "work.move", { workId: started.workId, areaId: two.areaId })).toMatchObject({ ok: false, code: "not_found" });
      // An open ask marks it for the person where it is.
      ok(run(sql, agent(started.sessionId), "ask.open", { askId: "ask_0001", kind: "provide", line: "Which?", why: "Two" }));
      expect(run(sql, agent(started.sessionId), "work.move", { workId: started.workId, areaId: two.areaId })).toMatchObject({ ok: false, code: "refused", reason: "marked" });
      ok(run(sql, agent(started.sessionId), "ask.withdraw", { askId: "ask_0001", why: "Found" }));
      // So does a result the owner has not seen; once they have looked, it moves.
      ok(run(sql, agent(started.sessionId), "result.add", { resultId: "res_0001", sid: started.sessionId, kind: "page", ref: "p", title: "P" }, T0 + MIN));
      expect(run(sql, agent(started.sessionId), "work.move", { workId: started.workId, areaId: two.areaId }, T0 + 2 * MIN)).toMatchObject({ ok: false, code: "refused", reason: "marked" });
      ok(run(sql, A, "seen.set", { subject: started.workId }, T0 + 3 * MIN));
      const { op } = ok<{ op: string }>(run(sql, agent(started.sessionId), "work.move", { workId: started.workId, areaId: two.areaId, why: "It is a refund" }, T0 + 4 * MIN));
      expect(row(sql, "work", started.workId)).toMatchObject({ area_id: two.areaId, placed_by: null });
      expect(ops(sql).at(-1)).toMatchObject({ name: "work.move", why: "It is a refund", area_id: two.areaId });
      ok(run(sql, A, "area.archive", { areaId: (() => { const x = area(sql, A, "Old"); return x.areaId; })() }));
      const old = sql.exec<{ id: string }>("SELECT id FROM area WHERE name = 'Old'")[0]!.id;
      expect(run(sql, A, "work.move", { workId: placed.workId, areaId: old })).toMatchObject({ ok: false, code: "refused", reason: "archived" });
      // The owner moves it, and it stays where they put it; undo puts it back.
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, "work", started.workId)).toMatchObject({ area_id: one.areaId });
      ok(run(sql, A, "work.move", { workId: started.workId, areaId: two.areaId }));
      expect(row(sql, "work", started.workId)).toMatchObject({ area_id: two.areaId, placed_by: "user:usr_a" });
      expect(run(sql, agent(two.sessionId), "work.move", { workId: started.workId, areaId: one.areaId })).toMatchObject({ ok: false, reason: "user_set" });
    });
  });

  it("work.rename names the work and its session; work.keep, work.reorder and work.decided", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const one = ok<{ workId: string; sessionId: string }>(run(sql, agent(areaSession), "work.start", { areaId, workId: wk(1), brief: "First" }));
      const two = work(sql, A, areaId, 2);
      const three = work(sql, A, areaId, 3);
      const own = agent(one.sessionId);
      ok(run(sql, own, "work.rename", { workId: one.workId, title: "Invoice totals" }));
      expect(row(sql, "work", one.workId)).toMatchObject({ title: "Invoice totals", title_by: `agent:${one.sessionId}` });
      expect(row(sql, "session", one.sessionId)).toMatchObject({ title: "Invoice totals" });
      // `session.rename` of a work's session is `work.rename`.
      const { op } = ok<{ op: string }>(run(sql, A, "session.rename", { sid: one.sessionId, title: "Totals" }));
      expect(row(sql, "work", one.workId)).toMatchObject({ title: "Totals", title_by: "user:usr_a" });
      for (const p of [own, agent(areaSession)]) expect(run(sql, p, "work.rename", { workId: one.workId, title: "Mine" })).toMatchObject({ ok: false, code: "refused", reason: "user_set" });
      expect(run(sql, A, "work.rename", { workId: one.workId, title: "x".repeat(121) })).toMatchObject({ ok: false, code: "invalid_request", reason: "title" });
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, "work", one.workId)).toMatchObject({ title: "Invoice totals" });
      expect(row(sql, "session", one.sessionId)).toMatchObject({ title: "Invoice totals" });

      ok(run(sql, A, "work.keep", { workId: one.workId, keep: true }));
      expect(row(sql, "work", one.workId)).toMatchObject({ keep: 1 });
      expect(run(sql, own, "work.keep", { workId: one.workId, keep: false })).toMatchObject({ ok: false, code: "not_found" });

      const order = () => sql.exec<{ id: string }>("SELECT id FROM work WHERE area_id = ? ORDER BY position", areaId).map((r) => r.id);
      expect(order()).toEqual([three.workId, two.workId, one.workId]);
      ok(run(sql, A, "work.reorder", { workId: one.workId, before: three.workId }));
      expect(order()).toEqual([one.workId, three.workId, two.workId]);
      ok(run(sql, A, "work.reorder", { workId: one.workId, before: null }));
      expect(order()).toEqual([three.workId, two.workId, one.workId]);
      expect(run(sql, own, "work.reorder", { workId: one.workId, before: null })).toMatchObject({ ok: false, code: "not_found" });
      expect(ops(sql).filter((o) => o.name === "work.reorder")).toEqual([]);

      // A decision is a line; its undo changes nothing and puts the question to the session, from the person.
      expect(run(sql, A, "work.decided", { workId: one.workId, line: "l", why: "w" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, own, "work.decided", { workId: one.workId, line: "l" })).toMatchObject({ ok: false, code: "invalid_request", reason: "why" });
      const decided = ok<{ op: string }>(run(sql, own, "work.decided", { workId: one.workId, line: "Round half up", why: "The ledger does" }));
      expect(ops(sql).at(-1)).toMatchObject({ name: "work.decided", why: "The ledger does", work_id: one.workId });
      ok(run(sql, A, "undo", { opId: decided.op }));
      expect(turns(sql, one.sessionId).at(-1)).toEqual({ input: 'You recorded this decision: "Round half up". The person questions it. Say what it would take to change it, or raise an ask.', by: "user:usr_a" });
      expect(row(sql, "op", decided.op)).toMatchObject({ undone_by: "user:usr_a" });
      expect(run(sql, A, "undo", { opId: decided.op })).toMatchObject({ ok: false, code: "refused", reason: "undone" });
    });
  });
});

describe("undo of an op of areas and work", () => {
  it("answers conflict when the rows have moved on, and force does it anyway; only who may call the inverse may", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const first = ok<{ op: string }>(run(sql, A, "work.rename", { workId: w.workId, title: "One" }));
      ok(run(sql, A, "work.rename", { workId: w.workId, title: "Two" }));
      expect(run(sql, B, "undo", { opId: first.op })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(w.sessionId), "undo", { opId: first.op })).toMatchObject({ ok: false, code: "not_found" });
      const conflict = run(sql, A, "undo", { opId: first.op });
      expect(conflict).toMatchObject({ ok: false, code: "conflict" });
      expect((conflict as unknown as { would: unknown[] }).would).toContainEqual({ row: `work:${w.workId}`, column: "title", now: "Two", op: "One", back: "Thing 1" });
      ok(run(sql, A, "undo", { opId: first.op, resolution: "force" }));
      expect(row(sql, "work", w.workId)).toMatchObject({ title: "Thing 1" });
      ok(run(sql, PLATFORM, "work.rename", { workId: w.workId, title: "Three" }));
    });
  });
});
