import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { Summary } from "../src/actors/session-log/contract.js";
import type { MutateReply, MutateRequest } from "../src/actors/org/contract.js";
import { STEPS, addNeedDetail, completeFolded } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { acceptSummary, feed, mutate } from "../src/actors/org/feed.js";
import { NEEDS_OPEN_MAX } from "../src/actors/org/mutations/table.js";

/** Needs, notes and anchors (design 026 5.1 to 5.3; work 174 stage 1), on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`needs-${seq}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, STEPS);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string): Principal => ({
  ...base,
  subject,
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", `member:${subject}`],
});
const agent = (session: string): Principal => ({ ...base, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });
const A = member("usr_a");
const B = member("usr_b");
const sid = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const T = sid(1);

function seedThread(sql: Sql, id: string, owner = "usr_a", summary: Partial<Summary> = {}, audience?: string): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({ id, owner, origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: `user:${owner}`, summary: { ...emptySummary({}, "First words"), ...summary }, ...(audience ? { audience } : {}) });
  });
}

let n = 0;
const send = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>, more: Partial<MutateRequest> = {}): MutateReply => {
  n += 1;
  return mutate(sql, Date.now() + n, p, { name, args, ...more }, `${name}:${JSON.stringify(args)}`);
};
const value = <V>(r: MutateReply): V => {
  expect(r).not.toHaveProperty("error");
  return (r as { value?: V }).value as V;
};
const refusal = (r: MutateReply) => (r as { error: { code: string; reason?: string } }).error;
const needs = (sql: Sql, s = T) => sql.exec<Record<string, unknown>>("SELECT * FROM need WHERE session_id = ? ORDER BY created_at, id", s);
const notes = (sql: Sql, s = T) => sql.exec<Record<string, unknown>>("SELECT * FROM note WHERE session_id = ? ORDER BY created_at, id", s);
const session = (sql: Sql, s = T) => sql.exec<Record<string, unknown>>("SELECT * FROM session WHERE id = ?", s)[0]!;
const turnsOwed = (sql: Sql) =>
  sql
    .exec<{ call: string; body: string }>("SELECT call, body FROM _owed ORDER BY n")
    .filter((r) => r.call === "SessionLog.accept")
    .map((r) => JSON.parse(r.body) as { sessionId: string; kind: string; body: { input?: string; ifBusy?: string }; principal?: Principal; cause?: string });

describe("thread.attention opens a need", () => {
  it("stores the question, its options and the anchor the runner sent", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 40 });
      const r = send(
        sql,
        agent(T),
        "thread.attention",
        { sid: T, what: "Which database?", options: [{ label: "Postgres", then: "I migrate tonight" }, { label: "Keep SQLite" }], recommend: 0, holds: "The migration" },
        { anchor: { turn: "tn_1", call: "call_9", seq: 37 } },
      );
      const { needId } = value<{ needId: string }>(r);
      expect(needId).toMatch(/^nd_/);
      expect(needs(sql)).toEqual([
        expect.objectContaining({ id: needId, what: "Which database?", recommend: 0, holds: "The migration", state: "open", at_seq: 37, at_call: "call_9", turn_id: "tn_1", answer: null }),
      ]);
      expect(JSON.parse(needs(sql)[0]!.options as string)).toEqual([{ label: "Postgres", then: "I migrate tonight" }, { label: "Keep SQLite" }]);
      expect(session(sql).blocked).toBe(1);
      // The feed carries it.
      const frame = feed(sql, Date.now(), A, {}) as { rows: { kind: string; id: string; [k: string]: unknown }[] };
      expect(frame.rows.find((row) => row.kind === "need")).toMatchObject({ id: needId, sessionId: T, state: "open", atSeq: 37, atCall: "call_9", turnId: "tn_1", options: [{ label: "Postgres", then: "I migrate tonight" }, { label: "Keep SQLite" }], answer: null });
    });
  });

  it("keeps a need's detail and carries it in the feed; none is null, one too long is refused, and asking again changes it", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 40 });
      const detail = "Run this and paste what it prints:\n\n```sh\nlog show --last 1h\n```";
      const { needId } = value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "Run the log command", detail }));
      expect(needs(sql)[0]).toMatchObject({ id: needId, detail });
      const rows = () => (feed(sql, Date.now(), A, {}) as { rows: { kind: string; id: string; [k: string]: unknown }[] }).rows.filter((row) => row.kind === "need");
      expect(rows()).toEqual([expect.objectContaining({ id: needId, detail })]);
      // The same question again with other words under it is the same need, showing the newer ones; with none, it keeps them.
      expect(value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "Run the log command", detail: "Or attach the file." })).needId).toBe(needId);
      expect(value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "Run the log command" })).needId).toBe(needId);
      expect(needs(sql)).toEqual([expect.objectContaining({ id: needId, detail: "Or attach the file." })]);
      expect(rows()).toEqual([expect.objectContaining({ id: needId, detail: "Or attach the file." })]);
      value(send(sql, agent(T), "thread.attention", { sid: T, what: "Which?", options: [{ label: "A" }], detail: "" }));
      expect(needs(sql)[1]).toMatchObject({ what: "Which?", detail: null });
      expect(refusal(send(sql, agent(T), "thread.attention", { sid: T, what: "Long", detail: "x".repeat(4001) }))).toMatchObject({ code: "invalid_request" });
      expect(refusal(send(sql, agent(T), "thread.attention", { sid: T, what: "Odd", detail: 3 }))).toMatchObject({ code: "invalid_request" });
      expect(needs(sql)).toHaveLength(2);
    });
  });

  it("gives a store from before `detail` the column, once, keeping its needs", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 40 });
      sql.exec("ALTER TABLE need DROP COLUMN detail");
      sql.exec("INSERT INTO need (id, session_id, what, state, at_seq, created_at, version, audience) VALUES ('nd_old', ?, 'Which?', 'open', 1, 1, 1, 'org')", T);
      addNeedDetail(sql);
      completeFolded(sql);
      expect(needs(sql)).toEqual([expect.objectContaining({ id: "nd_old", what: "Which?", detail: null })]);
    });
  });

  it("falls back to the last known sequence number when the runner sends no anchor", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 40 });
      value(send(sql, agent(T), "thread.attention", { sid: T, what: "Which?" }));
      expect(needs(sql)[0]).toMatchObject({ at_seq: 40, at_call: null, turn_id: null, options: null, recommend: null });
    });
  });

  it("believes an anchor only of the agent's own session", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 40 });
      // The platform acting on the thread with a (wrong) anchor: not this thread's log.
      value(send(sql, { ...agent(T), kind: "platform", session: undefined } as Principal, "thread.attention", { sid: T, what: "Which?" }, { anchor: { seq: 3, call: "x" } }));
      expect(needs(sql)[0]).toMatchObject({ at_seq: 40, at_call: null });
    });
  });

  it("refuses malformed options and a recommend outside them", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const five = Array.from({ length: 5 }, (_, i) => ({ label: `o${i}` }));
      expect(refusal(send(sql, agent(T), "thread.attention", { sid: T, what: "x", options: five }))).toMatchObject({ code: "invalid_request" });
      expect(refusal(send(sql, agent(T), "thread.attention", { sid: T, what: "x", options: [{ then: "no label" }] }))).toMatchObject({ code: "invalid_request" });
      expect(refusal(send(sql, agent(T), "thread.attention", { sid: T, what: "x", options: [{ label: "a" }], recommend: 1 }))).toMatchObject({ code: "invalid_request" });
      expect(refusal(send(sql, agent(T), "thread.attention", { sid: T, what: "x", recommend: 0 }))).toMatchObject({ code: "invalid_request" });
      expect(needs(sql)).toEqual([]);
      expect(session(sql).blocked).toBe(0);
    });
  });

  it(`holds up to ${NEEDS_OPEN_MAX} open needs, then refuses too_many_needs; the same question again is the same need`, async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const ids: string[] = [];
      for (let i = 0; i < NEEDS_OPEN_MAX; i++) ids.push(value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: `q${i}` }, { anchor: { call: "call_1" } })).needId);
      expect(new Set(ids).size).toBe(NEEDS_OPEN_MAX);
      expect(value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "q2" }, { anchor: { call: "call_1" } })).needId).toBe(ids[2]);
      expect(refusal(send(sql, agent(T), "thread.attention", { sid: T, what: "one more" }, { anchor: { call: "call_1" } }))).toMatchObject({ code: "refused", reason: "too_many_needs" });
      expect(needs(sql)).toHaveLength(NEEDS_OPEN_MAX);
      // Closing one makes room.
      value(send(sql, agent(T), "need.withdraw", { needId: ids[0] }));
      value(send(sql, agent(T), "thread.attention", { sid: T, what: "one more" }, { anchor: { call: "call_1" } }));
    });
  });

  it("a runner from before needs, which sends no anchor and no options, changes its one need's words instead of adding needs", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      // A need the new runner raised stays as it is.
      const asked = value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "Which database?", options: [{ label: "Postgres" }] }, { anchor: { call: "call_1" } })).needId;
      const first = value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "Waiting on review" })).needId;
      for (let i = 0; i < NEEDS_OPEN_MAX + 2; i++) expect(value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: `Waiting on review, try ${i}` })).needId).toBe(first);
      expect(needs(sql).map((n) => [n.id, n.what, n.state])).toEqual([
        [asked, "Which database?", "open"],
        [first, `Waiting on review, try ${NEEDS_OPEN_MAX + 1}`, "open"],
      ]);
      // The feed carries the new words.
      const frame = feed(sql, Date.now(), A, {}) as { rows: { kind: string; id: string; what?: string }[] };
      expect(frame.rows.find((row) => row.id === first)).toMatchObject({ kind: "need", what: `Waiting on review, try ${NEEDS_OPEN_MAX + 1}` });
      // Its `what: null` still clears it.
      value(send(sql, agent(T), "thread.attention", { sid: T, what: null }));
      expect(needs(sql).map((n) => n.state)).toEqual(["withdrawn", "withdrawn"]);
    });
  });

  it("what: null withdraws every open need", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      value(send(sql, agent(T), "thread.attention", { sid: T, what: "a" }, { anchor: { call: "call_1" } }));
      value(send(sql, agent(T), "thread.attention", { sid: T, what: "b" }, { anchor: { call: "call_1" } }));
      value(send(sql, agent(T), "thread.attention", { sid: T, what: null }));
      expect(needs(sql).map((r) => r.state)).toEqual(["withdrawn", "withdrawn"]);
      expect(session(sql).blocked).toBe(0);
    });
  });

  it("is the thread's own agent's", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, sid(2));
      expect(refusal(send(sql, A, "thread.attention", { sid: T, what: "x" }))).toMatchObject({ code: "not_found" });
      expect(refusal(send(sql, agent(sid(2)), "thread.attention", { sid: T, what: "x" }))).toMatchObject({ code: "not_found" });
    });
  });
});

describe("need.answer and need.withdraw", () => {
  const open = (sql: Sql, options?: unknown[]) => value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "Which database?", ...(options ? { options } : {}) })).needId;

  it("a choice records the answer and sends a turn authored by the person", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const needId = open(sql, [{ label: "Postgres" }, { label: "SQLite" }]);
      value(send(sql, A, "need.answer", { needId, option: 1, text: "for now" }));
      const row = needs(sql)[0]!;
      expect(row).toMatchObject({ state: "answered", answered_by: "user:usr_a" });
      expect(row.answered_at).not.toBeNull();
      expect(JSON.parse(row.answer as string)).toEqual({ option: 1, text: "for now", via: "choice" });
      expect(session(sql).blocked).toBe(0);
      const turns = turnsOwed(sql).filter((t) => t.kind === "turn");
      // The person's turn holds only their words (work 179); the platform's notice after it says which need they answer.
      expect(turns).toHaveLength(2);
      expect(turns[0]).toMatchObject({ sessionId: T, body: { ifBusy: "queue", input: "SQLite\n\nfor now" }, principal: { kind: "member", subject: "usr_a" } });
      expect(turns[1]).toMatchObject({ sessionId: T, body: { ifBusy: "steer" }, cause: "platform:reply" });
      expect(turns[1]!.principal).toBeUndefined();
      expect(turns[1]!.body.input).toContain(needId);
      expect(turns[1]!.body.input).toContain("Which database?");
      expect(turns[1]!.body.input).toContain('pressed the choice "SQLite"');
    });
  });

  it("a free reply needs no option; an answer needs one of the two", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const needId = open(sql);
      expect(refusal(send(sql, A, "need.answer", { needId }))).toMatchObject({ code: "invalid_request" });
      expect(refusal(send(sql, A, "need.answer", { needId, option: 0 }))).toMatchObject({ code: "invalid_request" });
      value(send(sql, A, "need.answer", { needId, text: "Postgres" }));
      expect(JSON.parse(needs(sql)[0]!.answer as string)).toEqual({ text: "Postgres", via: "reply" });
      // Answered once: a second answer is refused and sends nothing.
      expect(refusal(send(sql, A, "need.answer", { needId, text: "No, SQLite" }))).toMatchObject({ code: "refused", reason: "not_open" });
      // The person's words and the platform's notice of the one answer; nothing for the refused one.
      const turns = turnsOwed(sql).filter((t) => t.kind === "turn");
      expect(turns.map((t) => t.body.input === "Postgres")).toEqual([true, false]);
      expect(turns[1]!.body.input).toContain("They replied in words.");
    });
  });

  it("a typed answer may be as long as a message, such as a pasted log", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const needId = open(sql);
      expect(refusal(send(sql, A, "need.answer", { needId, text: "x".repeat(100_001) }))).toMatchObject({ code: "invalid_request", reason: "text" });
      const log = "line\n".repeat(10_000);
      value(send(sql, A, "need.answer", { needId, text: log }));
      expect(turnsOwed(sql).filter((t) => t.kind === "turn")[0]!.body.input).toBe(log.trim());
    });
  });

  it("is anyone's who may write to the thread, and nobody else's", async () => {
    await withOrg((sql) => {
      // A private thread: another member does not see it.
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      const needId = open(sql);
      expect(refusal(send(sql, B, "need.answer", { needId, text: "x" }))).toMatchObject({ code: "not_found" });
      expect(refusal(send(sql, agent(T), "need.answer", { needId, text: "x" }))).toMatchObject({ code: "not_found" });
      expect(needs(sql)[0]!.state).toBe("open");
      // An organisation thread whose writers are its members: another member may.
      seedThread(sql, sid(2), "usr_a");
      const other = value<{ needId: string }>(send(sql, agent(sid(2)), "thread.attention", { sid: sid(2), what: "y" }, { anchor: { call: "call_1" } })).needId;
      value(send(sql, B, "need.answer", { needId: other, text: "x" }));
      expect(needs(sql, sid(2))[0]).toMatchObject({ state: "answered", answered_by: "user:usr_b" });
      // Writers narrowed to its owner: not any more.
      sql.exec("UPDATE session SET writers = ? WHERE id = ?", JSON.stringify(["user:usr_a"]), sid(2));
      const third = value<{ needId: string }>(send(sql, agent(sid(2)), "thread.attention", { sid: sid(2), what: "z" }, { anchor: { call: "call_1" } })).needId;
      expect(refusal(send(sql, B, "need.answer", { needId: third, text: "x" }))).toMatchObject({ code: "not_found" });
    });
  });

  it("withdraw is the thread's own agent's", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, sid(2));
      const needId = open(sql);
      expect(refusal(send(sql, A, "need.withdraw", { needId }))).toMatchObject({ code: "not_found" });
      expect(refusal(send(sql, agent(sid(2)), "need.withdraw", { needId }))).toMatchObject({ code: "not_found" });
      value(send(sql, agent(T), "need.withdraw", { needId, why: "found it" }));
      expect(needs(sql)[0]).toMatchObject({ state: "withdrawn", answered_by: null });
      expect(session(sql).blocked).toBe(0);
      expect(turnsOwed(sql).filter((t) => t.kind === "turn")).toHaveLength(0);
    });
  });
});

describe("rule:reply and blocked", () => {
  const summary = (over: Partial<Summary>): Summary => ({ ...emptySummary({}, "First words"), ...over }) as Summary;

  it("a message does not answer a need raised after it was written", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const wrote = Date.now() - 60_000;
      send(sql, agent(T), "thread.attention", { sid: T, what: "Asked on reading it?" });
      // The log's word of the message reaches Org after the need the agent raised on reading it.
      acceptSummary(sql, Date.now(), { sessionId: T, revision: 1, summary: summary({ status: "running", lastSeq: 5, revision: 1 }), occurrences: [{ epoch: 1, seq: 5, kind: "message.received", by: "user:usr_b", at: wrote }] });
      expect(needs(sql).map((r) => r.state)).toEqual(["open"]);
      expect(session(sql).blocked).toBe(1);
    });
  });

  it("a person's message answers every open need, and the agent is told which", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const a = value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "First?" }, { anchor: { call: "call_1" } })).needId;
      const b = value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "Second?" }, { anchor: { call: "call_1" } })).needId;
      acceptSummary(sql, Date.now(), { sessionId: T, revision: 1, summary: summary({ status: "running", lastSeq: 5, revision: 1 }), occurrences: [{ epoch: 1, seq: 5, kind: "message.received", by: "user:usr_b", at: Date.now() + 1000 }] });
      const rows = needs(sql);
      expect(rows.map((r) => r.state)).toEqual(["answered", "answered"]);
      expect(rows.map((r) => JSON.parse(r.answer as string))).toEqual([{ via: "reply" }, { via: "reply" }]);
      expect(rows.map((r) => r.answered_by)).toEqual(["user:usr_b", "user:usr_b"]);
      expect(session(sql).blocked).toBe(0);
      const told = turnsOwed(sql).filter((t) => t.kind === "turn");
      expect(told).toHaveLength(1);
      expect(told[0]!.principal).toBeUndefined();
      expect(told[0]!.body.ifBusy).toBe("steer");
      expect(told[0]!.body.input).toContain(a);
      expect(told[0]!.body.input).toContain(b);
      expect(told[0]!.body.input).toContain("Second?");
    });
  });

  it("an agent's message answers nothing, and a reply with no open need tells nobody", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      acceptSummary(sql, Date.now(), { sessionId: T, revision: 1, summary: summary({ lastSeq: 2, revision: 1 }), occurrences: [{ epoch: 1, seq: 2, kind: "message.received", by: "user:usr_a", at: Date.now() }] });
      expect(turnsOwed(sql)).toHaveLength(0);
      value(send(sql, agent(T), "thread.attention", { sid: T, what: "First?" }));
      acceptSummary(sql, Date.now(), { sessionId: T, revision: 2, summary: summary({ lastSeq: 3, revision: 2 }), occurrences: [{ epoch: 1, seq: 3, kind: "message.received", by: `agent:${sid(9)}`, at: Date.now() }] });
      expect(needs(sql)[0]!.state).toBe("open");
      expect(session(sql).blocked).toBe(1);
    });
  });

  it("blocked is an open need, an open ask, a failed last turn or a refused newest input", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const at = (i: number) => new Date(1_700_000_000_000 + i * 1000).toISOString();
      const inbox = (rows: { id: string; error: string | null; i: number; kind?: string }[]) => rows.map((r) => ({ id: r.id, kind: r.kind ?? "turn", by: "user:usr_a", at: at(r.i), text: "x", error: r.error }));
      let revision = 0;
      const put = (over: Partial<Summary>) => {
        revision += 1;
        acceptSummary(sql, Date.now(), { sessionId: T, revision, summary: summary({ ...over, revision }), occurrences: [] });
        return session(sql).blocked;
      };
      expect(put({})).toBe(0);
      expect(put({ inbox: inbox([{ id: "tn_1", error: "limit", i: 1 }]) })).toBe(1);
      // A newer input that was accepted: the refusal is no longer the newest.
      expect(put({ inbox: inbox([{ id: "tn_1", error: "limit", i: 1 }, { id: "tn_2", error: null, i: 2 }]) })).toBe(0);
      // A refused entry that is not a turn does not block.
      expect(put({ inbox: inbox([{ id: "in_1", error: "limit", i: 3, kind: "interrupt" }]) })).toBe(0);
      expect(put({ lastTurn: { id: "tn_3", status: "failed" } as Summary["lastTurn"] })).toBe(1);
      expect(put({})).toBe(0);
    });
  });
});

describe("thread.ready writes a note; results and proposals keep their anchor", () => {
  it("writes the note with its anchor", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 12 });
      const { noteId } = value<{ noteId: string }>(send(sql, agent(T), "thread.ready", { sid: T, what: "The report is ready" }, { anchor: { turn: "tn_2", call: "call_3", seq: 11 } }));
      expect(noteId).toMatch(/^nt_/);
      expect(notes(sql)).toEqual([expect.objectContaining({ id: noteId, what: "The report is ready", result_id: null, at_seq: 11, at_call: "call_3", turn_id: "tn_2" })]);
      const frame = feed(sql, Date.now(), A, {}) as { rows: { kind: string; id: string; [k: string]: unknown }[] };
      expect(frame.rows.find((row) => row.kind === "note")).toMatchObject({ id: noteId, sessionId: T, what: "The report is ready", atSeq: 11, atCall: "call_3", turnId: "tn_2" });
    });
  });

  it("a result stores where it was added and when; a new pull request leaves a note", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 12 });
      value(send(sql, agent(T), "result.add", { resultId: "res_0000000000000001", sid: T, kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix" }, { anchor: { turn: "tn_2", call: "call_4", seq: 9 } }));
      const result = sql.exec<Record<string, unknown>>("SELECT * FROM result")[0]!;
      expect(result).toMatchObject({ at_seq: 9, at_call: "call_4", turn_id: "tn_2" });
      expect(result.created_at).toBeGreaterThan(0);
      expect(notes(sql)).toEqual([expect.objectContaining({ what: "Pull request: Fix", result_id: "res_0000000000000001", at_seq: 9, at_call: "call_4" })]);
    });
  });

  it("a proposal on the agent's own thread stores the call", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { lastSeq: 12 });
      value(send(sql, agent(T), "proposal.create", { proposalId: "prp_0000000000000001", kind: "done", target: T, what: "Shipped" }, { anchor: { turn: "tn_2", call: "call_5", seq: 10 } }));
      expect(sql.exec<Record<string, unknown>>("SELECT at_seq, at_call, turn_id FROM proposal")[0]).toEqual({ at_seq: 10, at_call: "call_5", turn_id: "tn_2" });
    });
  });

  it("deleting a thread removes its needs and notes from the feed", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const { needId } = value<{ needId: string }>(send(sql, agent(T), "thread.attention", { sid: T, what: "x" }));
      const { noteId } = value<{ noteId: string }>(send(sql, agent(T), "thread.ready", { sid: T, what: "y" }));
      value(send(sql, A, "thread.delete", { sid: T }));
      expect(needs(sql)).toEqual([]);
      expect(notes(sql)).toEqual([]);
      const gone = sql.exec<{ kind: string; id: string }>("SELECT kind, id FROM gone").map((g) => `${g.kind}:${g.id}`);
      expect(gone).toEqual(expect.arrayContaining([`need:${needId}`, `note:${noteId}`]));
    });
  });
});

describe("the schema step", () => {
  it("is idempotent, and a folded store gets the same tables", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      value(send(sql, agent(T), "thread.attention", { sid: T, what: "x" }));
      completeFolded(sql);
      completeFolded(sql);
      expect(needs(sql)).toHaveLength(1);
      const columns = (table: string) => sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).map((c) => c.name);
      expect(columns("result")).toEqual(expect.arrayContaining(["at_seq", "at_call", "turn_id", "created_at"]));
      expect(columns("proposal")).toEqual(expect.arrayContaining(["at_call", "turn_id"]));
      expect(columns("op")).toEqual(expect.arrayContaining(["at_call", "turn_id", "cause"]));
    });
  });
});
