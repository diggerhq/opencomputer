import { describe, expect, it } from "vitest";
import type { Sql } from "../src/durable/sql.js";
import { A, B, MIN, PLATFORM, T0, agent, area, cs, member, occurrences, ok, ops, row, run, turns, withOrg, wk, work } from "./org-areas-kit.js";

/** The mutations of asks, helpers, notes and seen (design 025, section 8.4). */

const choose = (askId: string, more: Record<string, unknown> = {}) => ({
  askId,
  kind: "choose",
  line: "Round half up or half even?",
  why: "The ledger and the invoice differ",
  options: [
    { id: "up", label: "Half up" },
    { id: "even", label: "Half even", detail: "What the bank does" },
  ],
  recommend: "up",
  ...more,
});

/** A product ask as the follow alarm writes it. */
function productAsk(sql: Sql, id: string, w: { workId: string; sessionId: string }, cause: string, options: string[]): void {
  sql.exec(
    `INSERT INTO ask (id, work_id, area_id, session_id, for_member, by, source, kind, cause, cause_key, line, why, options, recommend, state, opened_at, version, audience)
     VALUES (?, ?, NULL, ?, 'usr_a', 'platform', 'product', 'attention', ?, 'k', 'l', 'w', ?, ?, 'open', ?, 1, 'member:usr_a')`,
    id,
    w.workId,
    w.sessionId,
    cause,
    JSON.stringify(options.map((o) => ({ id: o, label: o }))),
    options[0],
    T0,
  );
}

describe("ask.open", () => {
  it("is a session's about its own work or its own area, with a line, a why, and for `choose` 2 to 4 options and a recommendation", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const other = work(sql, A, areaId, 2);
      const own = agent(w.sessionId);
      const out = ok<{ askId: string; open: number; person: string | null }>(run(sql, own, "ask.open", choose("ask_0001")));
      expect(out).toMatchObject({ askId: "ask_0001", open: 1 });
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ work_id: w.workId, area_id: null, session_id: w.sessionId, for_member: "usr_a", by: `agent:${w.sessionId}`, source: "agent", kind: "choose", recommend: "up", state: "open", audience: "member:usr_a", opened_at: T0 });
      expect(occurrences(sql)).toContain("ask.raised");
      // An ask writes no op.
      expect(ops(sql).filter((o) => o.name.startsWith("ask."))).toEqual([]);
      // The area's session asks about the area.
      ok(run(sql, agent(areaSession), "ask.open", { askId: "ask_0002", kind: "provide", line: "Which bank?", why: "Two accounts" }));
      expect(row(sql, "ask", "ask_0002")).toMatchObject({ work_id: null, area_id: areaId, session_id: areaSession, accepts: "text", options: "[]" });

      expect(run(sql, own, "ask.open", choose("ask_0001"))).toMatchObject({ ok: false, code: "taken" });
      expect(run(sql, A, "ask.open", choose("ask_0003"))).toMatchObject({ ok: false, code: "not_found" });
      // Not about another session's work.
      expect(run(sql, own, "ask.open", choose("ask_0003", { workId: other.workId }))).toMatchObject({ ok: false, code: "not_found" });
      const bad: [Record<string, unknown>, string, string][] = [
        [{ kind: "attention" }, "invalid_request", "kind"],
        [{ kind: "confirm" }, "invalid_request", "kind"],
        [{ line: "" }, "invalid_request", "line"],
        [{ line: "x".repeat(201) }, "invalid_request", "line"],
        [{ why: undefined }, "invalid_request", "why"],
        [{ why: "x".repeat(301) }, "invalid_request", "why"],
        [{ options: [{ id: "one", label: "One" }] }, "invalid_request", "options"],
        [{ options: [1, 2, 3, 4, 5].map((n) => ({ id: `o${n}`, label: `O ${n}` })) }, "invalid_request", "options"],
        [{ options: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }, "invalid_request", "options"],
        [{ options: [{ id: "a", label: "A", apply: { name: "work.finish", args: {} } }, { id: "b", label: "B" }] }, "invalid_request", "options"],
        [{ recommend: undefined }, "refused", "no_recommendation"],
        [{ recommend: "neither" }, "refused", "no_recommendation"],
        [{ askId: "nope" }, "invalid_request", "askId"],
      ];
      for (const [change, code, reason] of bad) expect(run(sql, own, "ask.open", choose("ask_0003", change)), reason).toMatchObject({ ok: false, code, reason });
      expect(run(sql, own, "ask.open", { kind: "provide", line: "l", why: "w", options: [{ id: "a", label: "A" }] })).toMatchObject({ ok: false, code: "invalid_request", reason: "options" });
      expect(run(sql, own, "ask.open", { kind: "provide", line: "l", why: "w", accepts: "image" })).toMatchObject({ ok: false, code: "invalid_request", reason: "accepts" });
      // A helper asks its parent, never the person.
      ok(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "Help" }));
      expect(run(sql, agent(cs(50)), "ask.open", choose("ask_0003"))).toMatchObject({ ok: false, code: "not_found" });
    });
  });

  it("checks an option's mutation when the ask is raised, as the person, writing nothing", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const theirs = area(sql, B, "Theirs");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      const withApply = (apply: unknown) => choose("ask_0001", { options: [{ id: "up", label: "Do it", apply }, { id: "even", label: "Leave it" }] });
      const refused = run(sql, own, "ask.open", withApply({ name: "work.move", args: { areaId: theirs.areaId } }));
      expect(refused).toMatchObject({ ok: false, code: "invalid_request", reason: "apply", option: "up", refusal: { code: "not_found" } });
      expect(run(sql, own, "ask.open", withApply({ name: "work.end", args: { as: "over" } }))).toMatchObject({ ok: false, reason: "apply", refusal: { code: "invalid_request", reason: "as" } });
      const before = sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM op")[0]!.c;
      ok(run(sql, own, "ask.open", withApply({ name: "work.end", args: { as: "dropped" } })));
      // The rehearsal wrote nothing: the work is open, no op, and the option carries the work it is about.
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: null });
      expect(sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM op")[0]!.c).toBe(before);
      expect(JSON.parse(row<{ options: string }>(sql, "ask", "ask_0001").options)[0]).toEqual({ id: "up", label: "Do it", apply: { name: "work.end", args: { as: "dropped", workId: w.workId } } });
    });
  });

  it("refuses the sixth open ask of a piece of work, and asks on finished or ended work", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      for (let n = 1; n <= 5; n += 1) ok(run(sql, own, "ask.open", choose(`ask_000${n}`)));
      const sixth = run(sql, own, "ask.open", choose("ask_0006"));
      expect(sixth).toMatchObject({ ok: false, code: "refused", reason: "too_many_open", message: "5 asks from this work are already waiting on the person. Decide what is cheap to revisit and record it with decided; ask the rest when one closes." });
      ok(run(sql, own, "ask.withdraw", { askId: "ask_0001", why: "Decided it myself" }));
      ok(run(sql, own, "ask.open", choose("ask_0006")));
      for (const id of ["ask_0002", "ask_0003", "ask_0004", "ask_0005", "ask_0006"]) ok(run(sql, own, "ask.withdraw", { askId: id, why: "No longer needed" }));
      ok(run(sql, own, "work.finish", { workId: w.workId, line: "Done" }));
      expect(run(sql, own, "ask.open", choose("ask_0007"))).toMatchObject({ ok: false, code: "refused", reason: "finished" });
      ok(run(sql, A, "work.end", { workId: w.workId, as: "done" }));
      expect(run(sql, own, "ask.open", choose("ask_0007"))).toMatchObject({ ok: false, code: "refused", reason: "ended" });
    });
  });
});

describe("ask.answer", () => {
  it("is the person's it is for; the raising session hears at once, from them", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      ok(run(sql, own, "ask.open", choose("ask_0001")));
      ok(run(sql, own, "ask.open", { askId: "ask_0002", kind: "provide", line: "Which account?", why: "Two match" }));
      // Not an agent's, not a member's who cannot see it; a member who can see it and is not the one asked is forbidden.
      expect(run(sql, own, "ask.answer", { askId: "ask_0001", answer: { choice: "up" } })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, B, "ask.answer", { askId: "ask_0001", answer: { choice: "up" } })).toMatchObject({ ok: false, code: "not_found" });
      ok(run(sql, A, "session.access", { sid: w.sessionId, mode: "org" }));
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ audience: "org" });
      expect(run(sql, B, "ask.answer", { askId: "ask_0001", answer: { choice: "up" } })).toMatchObject({ ok: false, code: "forbidden" });
      expect(run(sql, A, "ask.answer", { askId: "ask_0001", answer: { choice: "sideways" } })).toMatchObject({ ok: false, code: "invalid_request", reason: "choice" });
      expect(run(sql, A, "ask.answer", { askId: "ask_0002", answer: { choice: "up" } })).toMatchObject({ ok: false, code: "invalid_request", reason: "choice" });
      expect(run(sql, A, "ask.answer", { askId: "ask_0002", answer: { text: " " } })).toMatchObject({ ok: false, code: "invalid_request", reason: "answer" });

      expect(ok(run(sql, A, "ask.answer", { askId: "ask_0001", answer: { choice: "even", text: "Match the bank" } }, T0 + MIN))).toEqual({ state: "answered" });
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ state: "answered", answered_by: "user:usr_a", closed_at: T0 + MIN, answer: '{"choice":"even","text":"Match the bank"}' });
      expect(turns(sql, w.sessionId).at(-1)).toEqual({ input: 'Answer to your ask "Round half up or half even?": Half even (Match the bank).', by: "user:usr_a" });
      ok(run(sql, A, "ask.answer", { askId: "ask_0002", answer: { text: "The EUR one" } }));
      expect(turns(sql, w.sessionId).at(-1)).toEqual({ input: 'Answer to your ask "Which account?": The EUR one.', by: "user:usr_a" });
      expect(occurrences(sql).filter((k) => k === "ask.answered")).toHaveLength(2);
      expect(run(sql, A, "ask.answer", { askId: "ask_0001", answer: { choice: "up" } })).toMatchObject({ ok: false, code: "refused", reason: "not_open", state: "answered" });
    });
  });

  it("runs the chosen option's mutation as the person, in the same transaction, and says what it did", async () => {
    await withOrg((sql) => {
      const one = area(sql, A, "Billing");
      const two = area(sql, A, "Refunds");
      // Work no person placed, so its own session could have moved it; the person's answer does, as the person.
      const w = ok<{ workId: string; sessionId: string }>(run(sql, agent(one.sessionId), "work.start", { areaId: one.areaId, workId: wk(1), brief: "Refund March" }));
      const own = agent(w.sessionId);
      ok(run(sql, own, "ask.open", choose("ask_0001", { options: [{ id: "up", label: "Move it to Refunds", apply: { name: "work.move", args: { areaId: two.areaId } } }, { id: "even", label: "Leave it" }] })));
      const out = ok<{ state: string; applied: { name: string } }>(run(sql, A, "ask.answer", { askId: "ask_0001", answer: { choice: "up" } }));
      expect(out).toMatchObject({ state: "answered", applied: { name: "work.move" } });
      expect(row(sql, "work", w.workId)).toMatchObject({ area_id: two.areaId, placed_by: "user:usr_a" });
      expect(ops(sql).at(-1)).toMatchObject({ name: "work.move", by: "user:usr_a", work_id: w.workId });
      expect(row(sql, "op", ops(sql).at(-1)!.id)).toMatchObject({ cause_ask: "ask_0001" });
      expect(turns(sql, w.sessionId).at(-1)).toEqual({ input: `Answer to your ask "Round half up or half even?": Move it to Refunds.\nApplied: work.move ${w.workId} moved to ${two.areaId}.`, by: "user:usr_a" });
    });
  });

  it("is void when the option's mutation is refused now: nothing of it stays, and the session is told why", async () => {
    await withOrg((sql) => {
      const one = area(sql, A, "Billing");
      const two = area(sql, A, "Refunds");
      const w = work(sql, A, one.areaId, 1);
      const own = agent(w.sessionId);
      ok(run(sql, own, "ask.open", choose("ask_0001", { options: [{ id: "up", label: "Move it", apply: { name: "work.move", args: { areaId: two.areaId } } }, { id: "even", label: "Leave it" }] })));
      // Between the ask and the answer, the area it would move to is archived.
      ok(run(sql, A, "area.archive", { areaId: two.areaId }));
      const out = ok(run(sql, A, "ask.answer", { askId: "ask_0001", answer: { choice: "up" } }, T0 + MIN));
      expect(out).toEqual({ state: "void", voidReason: "archived" });
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ state: "void", void_reason: "archived", closed_at: T0 + MIN });
      expect(row(sql, "work", w.workId)).toMatchObject({ area_id: one.areaId });
      expect(turns(sql, w.sessionId).at(-1)).toEqual({ input: 'Answer to your ask "Round half up or half even?": Move it.\nIt could not be applied: archived. Nothing changed.', by: "user:usr_a" });
      expect(occurrences(sql)).toContain("ask.void");
    });
  });

  it("of a product ask does what its option says", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const before = turns(sql, w.sessionId).length;
      productAsk(sql, "ask_p001", w, "failed", ["retry", "leave", "drop"]);
      expect(ok(run(sql, A, "ask.answer", { askId: "ask_p001", answer: { choice: "retry" } }))).toEqual({ state: "answered", action: "retry" });
      expect(turns(sql, w.sessionId).slice(before)).toEqual([{ input: "Continue from where the last turn stopped.", by: "user:usr_a" }]);
      productAsk(sql, "ask_p002", w, "stalled", ["leave", "stop"]);
      ok(run(sql, A, "ask.answer", { askId: "ask_p002", answer: { choice: "leave" } }));
      expect(turns(sql, w.sessionId)).toHaveLength(before + 1);
      productAsk(sql, "ask_p003", w, "failed", ["retry", "leave", "drop"]);
      ok(run(sql, A, "ask.answer", { askId: "ask_p003", answer: { choice: "drop" } }, T0 + MIN));
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: T0 + MIN, ended_as: "dropped" });
      expect(row(sql, "ask", "ask_p003")).toMatchObject({ state: "answered", answer: '{"choice":"drop"}' });
    });
  });
});

describe("ask.withdraw", () => {
  it("is the raising session's, with a why, and a line the person can read", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      ok(run(sql, own, "ask.open", choose("ask_0001")));
      for (const p of [A, agent(areaSession)]) expect(run(sql, p, "ask.withdraw", { askId: "ask_0001", why: "w" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, own, "ask.withdraw", { askId: "ask_0001" })).toMatchObject({ ok: false, code: "invalid_request", reason: "why" });
      const { op } = ok<{ op: string }>(run(sql, own, "ask.withdraw", { askId: "ask_0001", why: "The bank's rule settles it" }, T0 + MIN));
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ state: "withdrawn", closed_at: T0 + MIN });
      expect(row(sql, "op", op)).toMatchObject({ name: "ask.withdraw", why: "The bank's rule settles it", work_id: w.workId, area_id: areaId, inverse: null });
      expect(run(sql, own, "ask.withdraw", { askId: "ask_0001", why: "Again" })).toMatchObject({ ok: false, code: "refused", reason: "not_open" });
      // The platform withdraws without a why and writes no op.
      ok(run(sql, own, "ask.open", choose("ask_0002")));
      const n = ops(sql).length;
      ok(run(sql, PLATFORM, "ask.withdraw", { askId: "ask_0002" }));
      expect(ops(sql)).toHaveLength(n);
    });
  });
});

describe("helpers", () => {
  it("session.start makes a helper of the caller's, in its work, with its access, and owes it the task", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      const out = ok<{ sid: string; title: string }>(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "Check the ledger for March", briefPath: "work/brief.md" }));
      expect(out).toMatchObject({ sid: cs(50), title: "Check the ledger for March" });
      expect(row(sql, "session", cs(50))).toMatchObject({ owner: "usr_a", work_id: w.workId, parent_session: w.sessionId, audience: "member:usr_a", writers: '["user:usr_a"]', created_by: `agent:${w.sessionId}`, closed_at: null });
      expect(turns(sql, cs(50))).toEqual([{ input: "Check the ledger for March\n\nYour brief is at work/brief.md.", by: `agent:${w.sessionId}` }]);
      expect(ops(sql).at(-1)).toMatchObject({ name: "session.start", work_id: w.workId, area_id: areaId, inverse: null });
      // For itself only; a person does not start helpers.
      expect(run(sql, own, "session.start", { parent: cs(50), task: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "session.start", { parent: w.sessionId, task: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "x" })).toMatchObject({ ok: false, code: "taken" });
      expect(run(sql, own, "session.start", { parent: w.sessionId, task: " " })).toMatchObject({ ok: false, code: "invalid_request", reason: "task" });
      // A helper's helper is in the same work.
      ok(run(sql, agent(cs(50)), "session.start", { sid: cs(51), parent: cs(50), task: "Deeper" }));
      expect(row(sql, "session", cs(51))).toMatchObject({ work_id: w.workId, parent_session: cs(50) });
    });
  });

  it("are at most 10 open under one session and 3 in an area that is not work", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      for (let n = 1; n <= 10; n += 1) ok(run(sql, own, "session.start", { sid: cs(100 + n), parent: w.sessionId, task: `Part ${n}` }));
      expect(run(sql, own, "session.start", { parent: w.sessionId, task: "Part 11" })).toMatchObject({ ok: false, code: "refused", reason: "too_many_helpers", message: "10 sessions you started are still open. You are woken when one ends a turn; wait for that, stop one you no longer need, or do this part yourself." });
      ok(run(sql, own, "session.stop", { sid: cs(101), why: "Not needed" }));
      ok(run(sql, own, "session.start", { sid: cs(111), parent: w.sessionId, task: "Part 11" }));

      const ar = agent(areaSession);
      for (let n = 1; n <= 3; n += 1) ok(run(sql, ar, "session.start", { sid: cs(200 + n), parent: areaSession, task: `Look ${n}` }));
      expect(run(sql, ar, "session.start", { parent: areaSession, task: "Look 4" })).toMatchObject({ ok: false, code: "refused", reason: "too_many_helpers", message: "An area keeps at most 3 helpers open. If this needs more than that, it is work: start_work." });
      // The area's helpers share its three.
      expect(run(sql, agent(cs(201)), "session.start", { parent: cs(201), task: "Under a helper" })).toMatchObject({ ok: false, reason: "too_many_helpers" });
    });
  });

  it("session.stop closes a helper and what it started, and only interrupts any other session", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const other = work(sql, A, areaId, 2);
      const own = agent(w.sessionId);
      ok(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "Help" }));
      ok(run(sql, agent(cs(50)), "session.start", { sid: cs(51), parent: cs(50), task: "Deeper" }));
      // Not another work's session.
      expect(run(sql, agent(other.sessionId), "session.stop", { sid: cs(50) })).toMatchObject({ ok: false, code: "not_found" });
      const out = ok<{ name: string; closed: boolean }>(run(sql, own, "session.stop", { sid: cs(50), why: "Wrong direction" }, T0 + MIN));
      expect(out).toMatchObject({ name: "Help", closed: true });
      expect(row(sql, "session", cs(50))).toMatchObject({ closed_at: T0 + MIN });
      expect(row(sql, "session", cs(51))).toMatchObject({ closed_at: T0 + MIN });
      expect(ops(sql).at(-1)).toMatchObject({ name: "session.stop", why: "Wrong direction", work_id: w.workId, inverse: null });
      // A closed helper starts nothing.
      expect(run(sql, agent(cs(50)), "session.start", { parent: cs(50), task: "More" })).toMatchObject({ ok: false, code: "refused", reason: "ended" });
      // The area's session stops a work's session by the work's id; the work is not closed by it.
      const stopped = ok<{ name: string; closed: boolean; sid: string }>(run(sql, agent(areaSession), "session.stop", { sid: w.workId }));
      expect(stopped).toMatchObject({ sid: w.sessionId, closed: false, name: "Thing 1" });
      expect(row(sql, "session", w.sessionId)).toMatchObject({ closed_at: null });
      expect(row(sql, "work", w.workId)).toMatchObject({ ended_at: null });
      ok(run(sql, A, "session.stop", { sid: w.sessionId }));
      expect(run(sql, B, "session.stop", { sid: w.sessionId })).toMatchObject({ ok: false, code: "not_found" });
    });
  });

  it("session.rename, session.delete and who reads a work's session", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const own = agent(w.sessionId);
      ok(run(sql, own, "session.start", { sid: cs(50), parent: w.sessionId, task: "Help" }));
      // Its parent names a helper until a person has.
      ok(run(sql, own, "session.rename", { sid: cs(50), title: "Ledger check" }));
      expect(run(sql, agent(cs(50)), "session.rename", { sid: cs(50), title: "Mine" })).toMatchObject({ ok: false, code: "not_found" });
      const { op } = ok<{ op: string }>(run(sql, A, "session.rename", { sid: cs(50), title: "March ledger" }));
      expect(run(sql, own, "session.rename", { sid: cs(50), title: "Again" })).toMatchObject({ ok: false, code: "refused", reason: "user_set" });
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, "session", cs(50))).toMatchObject({ title: "Ledger check" });
      // An area's session is named as its area.
      ok(run(sql, A, "session.rename", { sid: areaSession, title: "Invoices" }));
      expect(row(sql, "area", areaId)).toMatchObject({ name: "Invoices" });

      // A work's session and an area's are not deleted; a helper is, by its owner.
      expect(run(sql, A, "session.delete", { sid: w.sessionId })).toMatchObject({ ok: false, code: "refused", reason: "has_work" });
      expect(run(sql, A, "session.delete", { sid: areaSession })).toMatchObject({ ok: false, code: "refused", reason: "has_work" });
      ok(run(sql, own, "session.start", { sid: cs(51), parent: w.sessionId, task: "Other" }));
      ok(run(sql, A, "session.delete", { sid: cs(51) }));
      expect(sql.exec("SELECT 1 FROM session WHERE id = ?", cs(51))).toEqual([]);

      // Opened to the organization, the work, its asks, its ops and its helpers are read by every member; the area stays its owner's.
      ok(run(sql, own, "ask.open", choose("ask_0001")));
      ok(run(sql, A, "session.access", { sid: w.sessionId, mode: "org" }));
      expect(row(sql, "work", w.workId)).toMatchObject({ audience: "org" });
      expect(row(sql, "ask", "ask_0001")).toMatchObject({ audience: "org" });
      expect(row(sql, "session", cs(50))).toMatchObject({ audience: "org" });
      expect(row(sql, "area", areaId)).toMatchObject({ audience: "member:usr_a" });
      expect(sql.exec<{ audience: string }>("SELECT DISTINCT audience FROM op WHERE work_id = ? AND name <> 'session.access'", w.workId).map((r) => r.audience)).toEqual(["org"]);
      expect(run(sql, B, "session.access", { sid: w.sessionId, mode: "owner" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "session.access", { sid: areaSession, mode: "org" })).toMatchObject({ ok: false, code: "refused", reason: "area_session" });
      ok(run(sql, A, "session.writers", { sid: w.sessionId, writers: ["user:usr_a", "user:usr_b"] }));
      expect(row(sql, "work", w.workId)).toMatchObject({ audience: "member:usr_a" });
      ok(run(sql, B, "work.rename", { workId: w.workId, title: "Shared" }));
      ok(run(sql, A, "session.access", { sid: w.sessionId, mode: "owner" }));
      expect(row(sql, "work", w.workId)).toMatchObject({ audience: "member:usr_a" });
      expect(run(sql, B, "work.rename", { workId: w.workId, title: "Not mine" })).toMatchObject({ ok: false, code: "not_found" });
    });
  });
});

describe("notes.save", () => {
  it("writes a revision from the one it names, and another since is a conflict", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      const elsewhere = area(sql, A, "Refunds");
      const w = work(sql, A, areaId, 1);
      const out = ok<{ rev: number; op: string }>(run(sql, agent(w.sessionId), "notes.save", { areaId, baseRev: 0, text: "Invoices close on the 5th." }));
      expect(out.rev).toBe(1);
      expect(sql.exec("SELECT rev, text, audience FROM notes WHERE area_id = ?", areaId)).toEqual([{ rev: 1, text: "Invoices close on the 5th.", audience: "member:usr_a" }]);
      expect(run(sql, agent(areaSession), "notes.save", { areaId, baseRev: 0, text: "Other" })).toMatchObject({ ok: false, code: "conflict", rev: 1, text: "Invoices close on the 5th." });
      // A session outside the area, and another member: not found.
      expect(run(sql, agent(elsewhere.sessionId), "notes.save", { areaId, baseRev: 1, text: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, B, "notes.save", { areaId, baseRev: 1, text: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "notes.save", { areaId, baseRev: 1, text: "x", spans: [{ from: 0, to: 2, by: "user:usr_a" }] })).toMatchObject({ ok: false, code: "invalid_request", reason: "spans" });
      // Undo writes the old text as a new revision.
      ok(run(sql, A, "undo", { opId: out.op }));
      expect(sql.exec("SELECT rev, text FROM notes WHERE area_id = ?", areaId)).toEqual([{ rev: 2, text: "" }]);
      expect(sql.exec<{ rev: number }>("SELECT rev FROM notes_rev WHERE area_id = ? ORDER BY rev", areaId).map((r) => r.rev)).toEqual([1, 2]);
    });
  });

  it("by an agent that would change a person's lines becomes an ask, whose answer is the save", async () => {
    await withOrg((sql) => {
      const { areaId, sessionId: areaSession } = area(sql, A, "Billing");
      ok(run(sql, A, "notes.save", { areaId, baseRev: 0, text: "Never bill on a Sunday.\nAgent line.", spans: [{ from: 0, to: 1, by: "user:usr_a" }] }));
      const own = agent(areaSession);
      // Around the person's line, an agent writes freely.
      ok(run(sql, own, "notes.save", { areaId, baseRev: 1, text: "Top.\nNever bill on a Sunday.\nAgent line, changed." }));
      expect(JSON.parse(sql.exec<{ spans: string }>("SELECT spans FROM notes WHERE area_id = ?", areaId)[0]!.spans)).toEqual([{ from: 1, to: 2, by: "user:usr_a" }]);
      const refused = run(sql, own, "notes.save", { areaId, baseRev: 2, text: "Top.\nBill any day." });
      expect(refused).toMatchObject({ ok: false, code: "refused", reason: "asked" });
      const askId = (refused as unknown as { askId: string }).askId;
      expect(row(sql, "ask", askId)).toMatchObject({ state: "open", kind: "choose", recommend: "apply", area_id: areaId, session_id: areaSession, for_member: "usr_a", line: 'Change lines you wrote in the notes of "Billing"?' });
      expect(sql.exec("SELECT rev FROM notes WHERE area_id = ?", areaId)).toEqual([{ rev: 2 }]);
      // Asked again, the older ask is withdrawn: one waits, not two.
      const again = run(sql, own, "notes.save", { areaId, baseRev: 2, text: "Top.\nBill any day but Sunday." }) as unknown as { askId: string };
      expect(row(sql, "ask", askId)).toMatchObject({ state: "withdrawn" });
      const out = ok<{ state: string; applied: { name: string; value: { rev: number } } }>(run(sql, A, "ask.answer", { askId: again.askId, answer: { choice: "apply" } }));
      expect(out).toMatchObject({ state: "answered", applied: { name: "notes.save", value: { rev: 3 } } });
      expect(sql.exec("SELECT rev, text FROM notes WHERE area_id = ?", areaId)).toEqual([{ rev: 3, text: "Top.\nBill any day but Sunday." }]);
      expect(turns(sql, areaSession).at(-1)).toEqual({ input: 'Answer to your ask "Change lines you wrote in the notes of "Billing"?": Apply the change.\nApplied: notes.save saved as revision 3.', by: "user:usr_a" });
    });
  });
});

describe("seen.set", () => {
  it("is a member's own mark, and keeps where the visit started from", async () => {
    await withOrg((sql) => {
      const { areaId } = area(sql, A, "Billing");
      const w = work(sql, A, areaId, 1);
      const at = (subject: string) => sql.exec<{ at: number; prev_at: number | null }>("SELECT at, prev_at FROM seen WHERE member = 'usr_a' AND subject = ?", subject)[0];
      expect(ok(run(sql, A, "seen.set", { subject: areaId }, T0))).toEqual({ at: new Date(T0).toISOString(), prevAt: null });
      // Within ten minutes it is the same visit; after, the look before is where "new" counts from.
      ok(run(sql, A, "seen.set", { subject: areaId }, T0 + 5 * MIN));
      expect(at(areaId)).toEqual({ at: T0 + 5 * MIN, prev_at: null });
      ok(run(sql, A, "seen.set", { subject: areaId }, T0 + 30 * MIN));
      expect(at(areaId)).toEqual({ at: T0 + 30 * MIN, prev_at: T0 + 5 * MIN });
      ok(run(sql, A, "seen.set", { subject: areaId, all: true }, T0 + 31 * MIN));
      expect(at(areaId)).toEqual({ at: T0 + 31 * MIN, prev_at: T0 + 31 * MIN });
      ok(run(sql, A, "seen.set", { subject: w.workId }, T0 + HOUR_));
      expect(at(w.workId)).toEqual({ at: T0 + HOUR_, prev_at: T0 });
      expect(sql.exec("SELECT DISTINCT audience FROM seen")).toEqual([{ audience: "member:usr_a" }]);
      // Not another's area, not work they cannot see, not an agent's, not anything else.
      expect(run(sql, B, "seen.set", { subject: areaId })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, B, "seen.set", { subject: w.workId })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(w.sessionId), "seen.set", { subject: w.workId })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "seen.set", { subject: w.sessionId })).toMatchObject({ ok: false, code: "invalid_request", reason: "subject" });
      expect(run(sql, member("usr_c"), "seen.set", { subject: areaId })).toMatchObject({ ok: false, code: "not_found" });
    });
  });
});

const HOUR_ = 60 * MIN;
