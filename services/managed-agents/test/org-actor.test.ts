import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { Summary } from "../src/actors/session-log/contract.js";
import type { MutateReply, MutateRequest } from "../src/actors/org/contract.js";
import { STEPS } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { removeSession } from "../src/actors/org/mutations/remove-session.js";
import { readSession } from "../src/actors/org/records.js";
import { createSession, listSessions, patchSession } from "../src/actors/org/sessions.js";
import { acceptSummary, feed, mutate } from "../src/actors/org/feed.js";
import { overview } from "../src/actors/org/work.js";
import { accessOf } from "../src/actors/org/access.js";
import { reach } from "../src/actors/org/who-may.js";
import type { WorkEditItem, WorkEditResult } from "../src/actors/org/mutations/table.js";
import { create as attachmentCreate, ready as attachmentReady, read as attachmentRead, removeForSession } from "../src/actors/org/attachments.js";
import { begunOf, begunText, begunTold, begunTurn, routesDue, type RouteArgs } from "../src/actors/org/actor.js";

/** A person's actor and what is sent elsewhere (work 182), on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`actor-${seq}-${Math.random()}`), async (_instance, state) => {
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

function seedThread(sql: Sql, id: string, owner = "usr_a", summary: Partial<Summary> = {}, audience?: string, origin: "slack" | "api" | "app" = "api"): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({ id, owner, origin: { type: origin, client: null, slack: null }, machine: "org_t", createdBy: `user:${owner}`, summary: { ...emptySummary({}, "First words"), ...summary }, ...(audience ? { audience } : {}) });
  });
}
const fromSlack = (sql: Sql, id: string, owner = "usr_a"): void => seedThread(sql, id, owner, {}, undefined, "slack");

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
const turnsOwed = (sql: Sql) =>
  sql
    .exec<{ call: string; body: string }>("SELECT call, body FROM _owed ORDER BY n")
    .filter((r) => r.call === "SessionLog.accept")
    .map((r) => JSON.parse(r.body) as { sessionId: string; kind: string; body: { input?: string; ifBusy?: string; turnId?: string }; principal?: Principal; cause?: string });
const session = (sql: Sql, s: string) => sql.exec<Record<string, unknown>>("SELECT * FROM session WHERE id = ?", s)[0]!;
const actorId = (sql: Sql, who = "usr_a") => sql.exec<{ session_id: string }>("SELECT session_id FROM actor WHERE owner = ?", who)[0]!.session_id;
const route = (sql: Sql, id: string) => JSON.parse(sql.exec<{ args: string }>("SELECT args FROM op WHERE id = ?", id)[0]!.args) as RouteArgs;
const busy = { activeTurnId: "tn_9", status: "running" } as unknown as Partial<Summary>;
const say = (sql: Sql, args: Record<string, unknown> = {}): string => value<{ opId: string }>(send(sql, A, "say", { text: "Also fix the login page", from: { sid: T, seq: 12 }, ...args })).opId;
const answer = (sql: Sql, opId: string, args: Record<string, unknown>) => send(sql, agent(actorId(sql)), "route.answer", { opId, ...args });
const U = sid(2);
const share = (sql: Sql, id: string) => expect(patchSession(sql, Date.now(), A, id, { access: { mode: "org", people: [] } })).not.toHaveProperty("error");
/** The thread's log says the person's first message was read at `at`. */
let rev = 100;
const hears = (sql: Sql, id: string, at: number) => {
  rev += 1;
  acceptSummary(sql, at, { sessionId: id, revision: rev, summary: { ...emptySummary({}, "First words"), revision: rev } as Summary, occurrences: [{ epoch: 1, seq: rev, kind: "message.received", by: "user:usr_a", at }] });
};

const corrected = (sql: Sql, who = "usr_a") => sql.exec<{ what: string }>("SELECT what FROM correction WHERE owner = ? ORDER BY n", who).map((r) => r.what);
/** The actor arranges threads: for the message `opId`, or unasked. */
const edit = (sql: Sql, items: WorkEditItem[], opId?: string, why = "As you asked") => send(sql, agent(actorId(sql)), "work.edit", { items, why, ...(opId ? { opId } : {}) });
const edited = (sql: Sql, items: WorkEditItem[], opId?: string) => value<{ op: string | null; answered: boolean; items: WorkEditResult[] }>(edit(sql, items, opId));
const proposals = (sql: Sql) => sql.exec<{ id: string; kind: string; target: string; state: string; by: string }>("SELECT id, kind, target, state, by FROM proposal ORDER BY rowid");

/** The thread's log says how it is. */
const reports = (sql: Sql, id: string, summary: Partial<Summary>) => {
  rev += 1;
  acceptSummary(sql, Date.now(), { sessionId: id, revision: rev, summary: { ...emptySummary({}, "First words"), ...summary, revision: rev } as Summary, occurrences: [] });
};

/** The thread runs its first message, `by` its person outside the app. */
const begins = (sql: Sql, id: string, by = "user:usr_a") => {
  rev += 1;
  acceptSummary(sql, Date.now(), { sessionId: id, revision: rev, summary: { ...emptySummary({}, "First words"), activeTurnId: "tn_1", revision: rev } as Summary, occurrences: [{ epoch: 1, seq: 7, kind: "message.received", by, at: Date.now() }] });
};

describe("say", () => {
  it("asks the person's actor, with the words, the source and their threads only", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U, "usr_a", { agentTitle: "Login page" });
      seedThread(sql, sid(3), "usr_b", { agentTitle: "Somebody else's" });
      const id = say(sql);
      expect(route(sql, id)).toMatchObject({ state: "asking", to: null });
      const [turn] = turnsOwed(sql);
      expect(turn).toMatchObject({ sessionId: actorId(sql), cause: "platform:asked" });
      for (const part of [id, "Also fix the login page", T, U, "Login page"]) expect(turn!.body.input).toContain(part);
      expect(turn!.body.input).not.toContain("Somebody else's");
    });
  });

  it("does not let a person send from a thread they may not see", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      expect(refusal(send(sql, B, "say", { text: "x", from: { sid: T } })).code).toBe("not_found");
    });
  });
});

describe("files sent elsewhere", () => {
  const AT = "at_0000000000000001";
  const AT2 = "at_0000000000000002";
  const upload = (sql: Sql, id: string, p: Principal = A, done = true) => {
    expect(attachmentCreate(sql, Date.now(), p, T, id, { name: "spec.pdf", mimetype: "application/pdf", bytes: 10 })).toMatchObject({ ok: true });
    if (done) expect(attachmentReady(sql, Date.now(), p, id, '"e"')).toMatchObject({ ok: true });
  };
  const row = (sql: Sql, id: string) => sql.exec<{ session_id: string; object_session: string | null; state: string; turn_id: string | null }>("SELECT session_id, object_session, state, turn_id FROM attachment WHERE id = ?", id)[0]!;
  const deletes = (sql: Sql) => sql.exec<{ call: string; body: string }>("SELECT call, body FROM _owed WHERE call LIKE 'Attachments.%' ORDER BY n").map((r) => ({ call: r.call, ...JSON.parse(r.body) }));

  it("go with the words to the thread they are delivered to, their bytes where they were uploaded", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U);
      upload(sql, AT);
      const id = say(sql, { attachments: [AT] });
      expect(row(sql, AT)).toMatchObject({ session_id: T, state: "attached", turn_id: null });
      expect(turnsOwed(sql)[0]!.body.input).toContain('"spec.pdf"');
      value(answer(sql, id, { to: U }));
      const { turnId } = route(sql, id);
      const [words] = turnsOwed(sql).filter((t) => t.sessionId === U);
      expect(words!.body).toMatchObject({ input: "Also fix the login page", attachments: [{ id: AT, name: "spec.pdf", mimetype: "application/pdf", bytes: 10 }] });
      expect(row(sql, AT)).toEqual({ session_id: U, object_session: T, state: "attached", turn_id: turnId });
      expect(attachmentRead(sql, A, U, AT)).toMatchObject({ ok: true, objectSession: T });
      expect(attachmentRead(sql, A, T, AT)).toMatchObject({ ok: false, code: "attachment_not_found" });
    });
  });

  it("go with the words to a thread started for them, and again to the right one after a correction", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U);
      upload(sql, AT);
      const id = say(sql, { attachments: [AT] });
      value(answer(sql, id, { under: null }));
      const started = route(sql, id).to!;
      expect(turnsOwed(sql).find((t) => t.sessionId === started)!.body).toMatchObject({ attachments: [{ id: AT }] });
      expect(row(sql, AT)).toMatchObject({ session_id: started, object_session: T });
      value(send(sql, A, "route.correct", { opId: id, to: U }));
      expect(turnsOwed(sql).filter((t) => t.sessionId === U)[0]!.body).toMatchObject({ attachments: [{ id: AT }] });
      expect(row(sql, AT)).toMatchObject({ session_id: U, object_session: T });
    });
  });

  it("are only the person's own, stored and unsent, of the thread they wrote in", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      upload(sql, AT, A, false);
      expect(refusal(send(sql, A, "say", { text: "x", from: { sid: T }, attachments: [AT] })).code).toBe("refused");
      expect(attachmentReady(sql, Date.now(), A, AT, '"e"')).toMatchObject({ ok: true });
      expect(refusal(send(sql, A, "say", { text: "x", attachments: [AT] })).code).toBe("invalid_request");
      expect(refusal(send(sql, A, "say", { text: "x", from: { sid: T }, attachments: ["nope"] })).code).toBe("invalid_request");
      expect(refusal(send(sql, A, "say", { text: "x", from: { sid: T }, attachments: [AT2] })).code).toBe("not_found");
      say(sql, { attachments: [AT] });
      // Claimed: not sent a second time.
      expect(refusal(send(sql, A, "say", { text: "y", from: { sid: T }, attachments: [AT] })).code).toBe("refused");
    });
  });

  it("keep their bytes when either thread is deleted, and lose them with the one that holds them", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U);
      upload(sql, AT);
      value(answer(sql, say(sql, { attachments: [AT] }), { to: U }));
      sql.exec("DELETE FROM _owed WHERE call LIKE 'Attachments.%'");
      // The thread it was written in: its prefix still holds the moved file's object, so it is not removed whole.
      removeForSession(sql, Date.now(), T);
      expect(deletes(sql)).toEqual([]);
      removeForSession(sql, Date.now(), U);
      expect(deletes(sql)).toContainEqual({ call: "Attachments.delete", sessionId: T, id: AT });
    });
  });
});

describe("the actor is hidden", () => {
  it("is in no list or feed, its own person's included", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      say(sql);
      const id = actorId(sql);
      for (const p of [A, B]) expect(JSON.stringify(feed(sql, Date.now(), p, {}))).not.toContain(id);
      expect(JSON.stringify(listSessions(sql, A, {}))).not.toContain(id);
    });
  });
});

describe("route.answer", () => {
  it("delivers to an idle thread as the person, and tells its agent where the words came from", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U);
      const id = say(sql);
      value(answer(sql, id, { to: U, why: "It is about the login page" }));
      expect(route(sql, id)).toMatchObject({ state: "sent", to: U, started: false, why: "It is about the login page" });
      const [words, note] = turnsOwed(sql).filter((t) => t.sessionId === U);
      expect(words).toMatchObject({ body: { input: "Also fix the login page" }, principal: { kind: "member", subject: "usr_a" } });
      expect(note!.body.input).toContain(T);
      expect(sql.exec("SELECT from_session, from_seq FROM sent_from WHERE session_id = ?", U)).toEqual([{ from_session: T, from_seq: 12 }]);
    });
  });

  it("starts a thread under the one it names", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const id = say(sql);
      value(answer(sql, id, { under: T }));
      const { to, started } = route(sql, id);
      expect(started).toBe(true);
      expect(session(sql, to!)).toMatchObject({ parent_session: T, owner: "usr_a", role: null });
    });
  });

  it("sends to a thread at work at once, and tells its agent where the words came from when it comes to them", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U, "usr_a", busy);
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      const { turnId } = route(sql, id);
      expect(route(sql, id)).toMatchObject({ state: "sent", to: U, waits: true });
      const owed = () => turnsOwed(sql).filter((t) => t.sessionId === U);
      expect(owed()).toEqual([expect.objectContaining({ body: { input: "Also fix the login page", ifBusy: "queue" } })]);
      reports(sql, U, busy);
      expect(owed()).toHaveLength(1);
      reports(sql, U, { activeTurnId: turnId, status: "running" });
      reports(sql, U, { activeTurnId: turnId, status: "running" });
      expect(owed()).toHaveLength(2);
      expect(owed()[1]!.body).toMatchObject({ ifBusy: "steer", input: expect.stringContaining(T) as string });
      expect(route(sql, id).waits).toBe(false);
    });
  });

  it("tells it nothing of a thread it may no longer read by then", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      seedThread(sql, U, "usr_a", busy, "member:usr_a");
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      share(sql, U);
      reports(sql, U, { activeTurnId: route(sql, id).turnId, status: "running" });
      expect(turnsOwed(sql).filter((t) => t.sessionId === U)).toHaveLength(1);
    });
  });

  it("is only for the person's own actor, and only for their threads", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, sid(3), "usr_b", {}, "org");
      const id = say(sql);
      expect(refusal(send(sql, agent(T), "route.answer", { opId: id, to: T })).code).toBe("not_found");
      expect(refusal(send(sql, A, "route.answer", { opId: id, to: T })).code).toBe("not_found");
      expect(refusal(answer(sql, id, { to: sid(3) }))).toMatchObject({ code: "not_found", reason: "to" });
    });
  });

  it("is too late once the deadline sent the words to a new thread, which happens once", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const id = say(sql);
      const late = Date.now() + 60_000;
      transact(sql, late, (tx) => routesDue(tx));
      transact(sql, late, (tx) => routesDue(tx));
      expect(route(sql, id)).toMatchObject({ state: "sent", started: true });
      expect(sql.exec("SELECT id FROM session WHERE role IS NULL")).toHaveLength(2);
      expect(refusal(answer(sql, id, { to: T }))).toMatchObject({ reason: "too_late" });
    });
  });

  it("does not show a private thread to the readers of a shared one", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", { agentTitle: "Private" }, "member:usr_a");
      seedThread(sql, U, "usr_a", {}, "org");
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      value(send(sql, A, "route.confirm", { opId: id }));
      expect(turnsOwed(sql).filter((t) => t.sessionId === U)).toHaveLength(1);
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
    });
  });
});

describe("route.correct", () => {
  it("takes the words back from the wrong thread and delivers them to the right one", async () => {
    await withOrg((sql) => {
      for (const s of [T, U, sid(3)]) seedThread(sql, s);
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      const { turnId } = route(sql, id);
      value(send(sql, A, "route.correct", { opId: id, to: sid(3) }));
      expect(turnsOwed(sql)).toContainEqual(expect.objectContaining({ sessionId: U, kind: "cancel", body: { turnId } }));
      expect(turnsOwed(sql).filter((t) => t.sessionId === sid(3))[0]).toMatchObject({ body: { input: "Also fix the login page" } });
      expect(sql.exec("SELECT session_id FROM sent_from")).toEqual([{ session_id: sid(3) }]);
      expect(corrected(sql)).toEqual([expect.stringMatching(new RegExp(`Also fix the login page.*${U}.*${sid(3)}`))]);
    });
  });

  it("only cancels what a thread at work has not come to, and tells its agent if it had after all", async () => {
    for (const [then, told] of [["cancelled", 0], ["running", 1]] as const) {
      await withOrg((sql) => {
        for (const s of [T, sid(3)]) seedThread(sql, s);
        seedThread(sql, U, "usr_a", busy);
        const id = say(sql);
        value(answer(sql, id, { to: U }));
        const { turnId } = route(sql, id);
        value(send(sql, A, "route.correct", { opId: id, to: sid(3) }));
        const mistakes = () => turnsOwed(sql).filter((t) => t.sessionId === U && t.cause === "platform:taken_back");
        expect(turnsOwed(sql)).toContainEqual(expect.objectContaining({ sessionId: U, kind: "cancel", body: { turnId } }));
        expect(mistakes()).toEqual([]);
        reports(sql, U, then === "running" ? { activeTurnId: turnId, status: "running" } : ({ ...busy, lastTurn: { id: turnId, status: "cancelled" } } as unknown as Partial<Summary>));
        expect(mistakes()).toHaveLength(told);
        expect(turnsOwed(sql).filter((t) => t.sessionId === U && t.cause === `platform:from:${T}`)).toEqual([]);
      });
    }
  });

  it("moves a thread it started rather than start another", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const id = say(sql);
      value(answer(sql, id, {}));
      const { to } = route(sql, id);
      value(send(sql, A, "route.correct", { opId: id, under: T }));
      expect(route(sql, id).to).toBe(to);
      expect(session(sql, to!)).toMatchObject({ parent_session: T, placed_by: "user:usr_a" });
    });
  });

  it("makes the thread it started done when the words go to another", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U);
      const id = say(sql);
      value(answer(sql, id, {}));
      const { to } = route(sql, id);
      value(send(sql, A, "route.correct", { opId: id, to: U }));
      expect(session(sql, to!).done_at).not.toBeNull();
      expect(route(sql, id)).toMatchObject({ to: U, started: false });
    });
  });
});

describe("who reads what", () => {
  const audience = (sql: Sql, id: string) => sql.exec<{ audience: string }>("SELECT audience FROM op WHERE id = ?", id)[0]!.audience;

  it("keeps what was sent elsewhere the person's when its thread is shared", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      const id = say(sql);
      share(sql, T);
      expect(session(sql, T).audience).toBe("org");
      expect(audience(sql, id)).toBe("member:usr_a");
      expect(JSON.stringify(feed(sql, Date.now(), B, {}))).not.toContain("Also fix the login page");
    });
  });

  it("asks before private words reach a thread others read", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      seedThread(sql, U, "usr_a", {}, "org");
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      expect(route(sql, id)).toMatchObject({ state: "confirm", to: U, turnId: null });
      expect(turnsOwed(sql).filter((t) => t.sessionId === U)).toEqual([]);
      expect(refusal(send(sql, B, "route.confirm", { opId: id })).code).toBe("not_found");
      // And under one: started on its own, for the person alone.
      const other = say(sql);
      value(answer(sql, other, { under: U }));
      expect(session(sql, route(sql, other).to!)).toMatchObject({ parent_session: null, audience: "member:usr_a" });
    });
  });

  it("stops the receiving agent reading the source once more people read that agent", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      seedThread(sql, U, "usr_a", {}, "member:usr_a");
      value(answer(sql, say(sql), { to: U }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toHaveLength(1);
      share(sql, U);
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
    });
  });

  it("lets nobody put a thread under an actor", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      say(sql);
      expect(refusal(send(sql, A, "thread.place", { sid: T, parent: actorId(sql) })).code).toBe("not_found");
      expect(session(sql, T).parent_session).toBeNull();
      expect(createSession(sql, Date.now(), A, { input: "x", parent: actorId(sql) } as never, "h", "org_t", [])).toMatchObject({ ok: false });
      expect(sql.exec("SELECT 1 FROM session WHERE parent_session = ?", actorId(sql))).toEqual([]);
    });
  });

  it("starts its actor on Claude, the harness that can go without a shell", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      say(sql);
      const starts = sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'Computer.start'").map((r) => JSON.parse(r.body) as { sessionId: string; harness?: string });
      expect(starts).toContainEqual(expect.objectContaining({ sessionId: actorId(sql), harness: "claude" }));
    });
  });
});

describe("nothing said is lost", () => {
  it("keeps what is not delivered when its thread is deleted", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const id = say(sql);
      transact(sql, Date.now(), (tx) => removeSession(tx, readSession(sql, T)!));
      expect(route(sql, id)).toMatchObject({ state: "asking", from: null });
      transact(sql, Date.now() + 60_000, (tx) => routesDue(tx));
      expect(route(sql, id)).toMatchObject({ state: "sent", started: true });
    });
  });

  it("sends what waits for a yes in every snapshot, however old", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      seedThread(sql, U, "usr_a", {}, "org");
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      expect(route(sql, id).state).toBe("confirm");
      sql.exec("UPDATE op SET at = 1 WHERE id = ?", id);
      expect(JSON.stringify(feed(sql, Date.now(), A, {}))).toContain(id);
    });
  });
});

describe("a correction", () => {
  it("stops the thread it started, which its late word does not reopen", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U);
      const id = say(sql);
      value(answer(sql, id, {}));
      const { to, turnId } = route(sql, id);
      const at = Date.now();
      value(send(sql, A, "route.correct", { opId: id, to: U }));
      expect(turnsOwed(sql)).toContainEqual(expect.objectContaining({ sessionId: to, kind: "cancel", body: { turnId } }));
      expect(turnsOwed(sql)).toContainEqual(expect.objectContaining({ sessionId: to, kind: "interrupt" }));
      expect(sql.exec("SELECT session_id FROM sent_from")).toEqual([{ session_id: U }]);
      hears(sql, to!, at);
      expect(session(sql, to!).done_at).not.toBeNull();
      hears(sql, to!, Date.now() + 60_000);
      expect(session(sql, to!).done_at).toBeNull();
    });
  });

  it("brings it back to the thread it was written in, another person's they write to", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_b", {}, "org");
      sql.exec("UPDATE session SET writers = ? WHERE id = ?", JSON.stringify("members"), T);
      const id = say(sql);
      value(answer(sql, id, {}));
      value(send(sql, A, "route.correct", { opId: id, to: T }));
      expect(route(sql, id)).toMatchObject({ state: "sent", to: T, started: false });
    });
  });
});

describe("work.edit, for a message", () => {
  const four = (sql: Sql) => {
    for (const i of [1, 2, 3, 4]) seedThread(sql, sid(i), "usr_a", { agentTitle: `Thread ${i}` });
  };

  it("moves, names and puts away several threads as one op, which one Undo takes back", async () => {
    await withOrg((sql) => {
      four(sql);
      const id = say(sql, { text: "Put 2 and 3 under 1, call 2 Login, and 4 away" });
      const done = edited(sql, [{ thread: U, under: T, title: "Login" }, { thread: sid(3), under: T }, { thread: sid(4), earlier: true }], id);
      expect(done.items.map((i) => [i.thread, i.change, i.result])).toEqual([[U, "under", "applied"], [U, "title", "applied"], [sid(3), "under", "applied"], [sid(4), "earlier", "applied"]]);
      expect(session(sql, U)).toMatchObject({ parent_session: T, title: "Login", title_by: "user:usr_a", placed_by: "user:usr_a" });
      expect(session(sql, sid(4)).earlier_at).not.toBeNull();
      expect(route(sql, id)).toMatchObject({ state: "arranged", to: null, edit: { op: done.op, offers: [], left: null, did: "Moved 2 threads under “Thread 1”, renamed “Thread 2” to “Login”, put “Thread 4” in Earlier" } });

      expect(refusal(send(sql, B, "undo", { opId: done.op })).code).toBe("not_found");
      value(send(sql, A, "undo", { opId: done.op }));
      expect(session(sql, U)).toMatchObject({ parent_session: null, title: null });
      expect(session(sql, sid(3)).parent_session).toBeNull();
      expect(session(sql, sid(4)).earlier_at).toBeNull();
      expect(corrected(sql)).toHaveLength(1);
    });
  });

  it("is the message's answer: no new thread at the deadline, and no second answer", async () => {
    await withOrg((sql) => {
      four(sql);
      const id = say(sql);
      edited(sql, [{ thread: U, under: T }], id);
      transact(sql, Date.now() + 60_000, (tx) => routesDue(tx));
      expect(sql.exec("SELECT 1 FROM session WHERE role IS NULL")).toHaveLength(4);
      expect(refusal(answer(sql, id, { to: U }))).toMatchObject({ reason: "too_late" });
      expect(refusal(edit(sql, [{ thread: sid(3), under: T }], id))).toMatchObject({ reason: "too_late" });
    });
  });

  it("leaves the message to be delivered when nothing came of it", async () => {
    await withOrg((sql) => {
      four(sql);
      const id = say(sql);
      expect(edited(sql, [{ thread: U, under: null }, { thread: sid(9), under: T }], id)).toEqual({
        op: null,
        answered: false,
        items: [
          { thread: U, change: "under", result: "refused", reason: "already" },
          { thread: sid(9), change: "under", result: "refused", reason: "not_found" },
        ],
      });
      expect(route(sql, id).state).toBe("asking");
      value(answer(sql, id, { to: U }));
      expect(route(sql, id)).toMatchObject({ state: "sent", to: U });
    });
  });

  it("only offers Done, on the proposal its own agent made when there is one", async () => {
    await withOrg((sql) => {
      four(sql);
      value(send(sql, agent(U), "proposal.create", { proposalId: "prp_0000000000000001", kind: "done", target: U, what: "Fixed the login page", args: {} }));
      const id = say(sql);
      const done = edited(sql, [{ thread: U, done: true }, { thread: sid(3), done: true }], id);
      expect(done).toMatchObject({ op: null, items: [{ result: "offered" }, { result: "offered" }] });
      expect(session(sql, U).done_at).toBeNull();
      expect(proposals(sql).map((p) => [p.target, p.kind, p.state])).toEqual([[U, "done", "open"], [sid(3), "done", "open"]]);
      expect(proposals(sql)[0]!.by).toBe(`agent:${U}`);
      const { edit: e, state } = route(sql, id);
      expect(state).toBe("arranged");
      expect(e!.offers.map((o) => o.what)).toEqual(["Mark “Thread 2” done", "Mark “Thread 3” done"]);
      value(send(sql, A, "proposal.accept", { proposalId: e!.offers[1]!.proposalId }));
      expect(session(sql, sid(3)).done_at).not.toBeNull();
    });
  });

  it("offers a move to where more people read, which an Undo could not take back", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "org");
      seedThread(sql, U, "usr_a", {}, "member:usr_a");
      const id = say(sql, { from: undefined });
      expect(edited(sql, [{ thread: U, under: T }], id)).toMatchObject({ op: null, items: [{ result: "offered" }] });
      expect(session(sql, U).parent_session).toBeNull();
      value(send(sql, A, "proposal.accept", { proposalId: route(sql, id).edit!.offers[0]!.proposalId }));
      expect(session(sql, U).parent_session).toBe(T);
    });
  });

  it("puts nothing in Earlier that is at work or waits on them, and no thread under a done one or itself", async () => {
    await withOrg((sql) => {
      four(sql);
      seedThread(sql, sid(5), "usr_a", busy);
      value(send(sql, A, "thread.done", { sid: sid(4) }));
      sql.exec("UPDATE session SET blocked = 1 WHERE id = ?", sid(3));
      const id = say(sql);
      const { items } = edited(sql, [{ thread: sid(5), earlier: true }, { thread: sid(3), earlier: true }, { thread: U, under: sid(4) }, { thread: T, under: T }], id);
      expect(items.map((i) => [i.result, i.reason])).toEqual([["refused", "working"], ["refused", "waits_on_them"], ["refused", "under_done"], ["refused", "cycle"]]);
    });
  });

  it("reopens a done thread it was asked to bring back", async () => {
    await withOrg((sql) => {
      four(sql);
      value(send(sql, A, "thread.done", { sid: U }));
      edited(sql, [{ thread: U, done: false }], say(sql));
      expect(session(sql, U).done_at).toBeNull();
    });
  });

  it("is for the person's own actor and their own threads", async () => {
    await withOrg((sql) => {
      four(sql);
      seedThread(sql, sid(6), "usr_b", {}, "org");
      const id = say(sql);
      const items = [{ thread: U, under: T }];
      for (const p of [A, agent(T)]) expect(refusal(send(sql, p, "work.edit", { items, why: "x", opId: id })).code).toBe("not_found");
      value(send(sql, B, "say", { text: "Mine" }));
      expect(refusal(send(sql, agent(actorId(sql, "usr_b")), "work.edit", { items, why: "x", opId: id })).code).toBe("not_found");
      expect(edited(sql, [{ thread: sid(6), title: "Mine" }, { thread: U, under: sid(6) }, { thread: actorId(sql), title: "Me" }], id).items.map((i) => i.reason)).toEqual(["not_found", "under_not_found", "not_found"]);
      for (const bad of [[], [{ thread: "x" }], [{ thread: U, title: " " }], [{ thread: U, done: "yes" }]]) expect(refusal(edit(sql, bad as never, id)).code).toBe("invalid_request");
    });
  });

  it("takes what was so already as an answer", async () => {
    await withOrg((sql) => {
      four(sql);
      const id = say(sql);
      expect(edited(sql, [{ thread: U, under: null }], id)).toMatchObject({ op: null, answered: true });
      expect(route(sql, id)).toMatchObject({ state: "arranged", edit: { did: null, left: "Left “Thread 2” as it was: it was so already" } });
    });
  });

  it("swaps a thread and the one under it, whatever the order, and Undo swaps them back", async () => {
    await withOrg((sql) => {
      four(sql);
      value(send(sql, A, "thread.place", { sid: T, parent: sid(4) }));
      value(send(sql, A, "thread.place", { sid: U, parent: T }));
      const { op, items } = edited(sql, [{ thread: T, under: U }, { thread: U, under: sid(4) }], say(sql));
      expect(items.map((i) => i.result)).toEqual(["applied", "applied"]);
      expect([session(sql, T).parent_session, session(sql, U).parent_session]).toEqual([U, sid(4)]);
      value(send(sql, A, "undo", { opId: op }));
      expect([session(sql, T).parent_session, session(sql, U).parent_session]).toEqual([sid(4), T]);
    });
  });

  it("puts away only its person's threads, and what it brings back does not age again at once", async () => {
    await withOrg((sql) => {
      four(sql);
      seedThread(sql, sid(6), "usr_b", {}, "org");
      sql.exec("UPDATE session SET parent_session = ? WHERE id = ?", U, sid(6));
      edited(sql, [{ thread: U, earlier: true }], say(sql));
      expect(session(sql, U).earlier_at).not.toBeNull();
      expect(session(sql, sid(6)).earlier_at).toBeNull();
      edited(sql, [{ thread: U, earlier: false }], say(sql));
      expect(session(sql, U)).toMatchObject({ earlier_at: null, brought_back_at: expect.any(Number) });
    });
  });

  it("“Not that” leaves what was changed since, and the thread's own word that it is done", async () => {
    await withOrg((sql) => {
      four(sql);
      value(send(sql, agent(sid(3)), "proposal.create", { proposalId: "prp_0000000000000001", kind: "done", target: sid(3), what: "Fixed the login page", args: {} }));
      const id = say(sql);
      edited(sql, [{ thread: U, title: "Login" }, { thread: sid(4), under: T }, { thread: sid(3), done: true }], id);
      value(send(sql, A, "thread.rename", { sid: U, title: "Sign in" }));
      value(send(sql, A, "route.correct", { opId: id }));
      expect(session(sql, U).title).toBe("Sign in");
      expect(session(sql, sid(4)).parent_session).toBeNull();
      expect(proposals(sql).map((p) => p.state)).toEqual(["open"]);
      expect(route(sql, id)).toMatchObject({ state: "sent", started: true });
      expect(route(sql, id).edit).toBeUndefined();
    });
  });

  it("is taken back by “Not that”, offers too, and the words are delivered", async () => {
    await withOrg((sql) => {
      four(sql);
      const id = say(sql);
      edited(sql, [{ thread: U, under: T }, { thread: sid(3), done: true }], id);
      value(send(sql, A, "route.correct", { opId: id, to: sid(4) }));
      expect(session(sql, U).parent_session).toBeNull();
      expect(proposals(sql).map((p) => p.state)).not.toContain("open");
      expect(route(sql, id)).toMatchObject({ state: "sent", to: sid(4) });
      expect(turnsOwed(sql).filter((t) => t.sessionId === sid(4))[0]).toMatchObject({ body: { input: "Also fix the login page" } });
      expect(corrected(sql).at(-1)).toContain("you took it as about their threads");
      // It is told so the next time it is asked, and nobody else's is.
      say(sql, { text: "And another" });
      const input = turnsOwed(sql).filter((t) => t.sessionId === actorId(sql)).at(-1)!.body.input!;
      expect(input).toContain("What they have put right before");
      expect(corrected(sql, "usr_b")).toEqual([]);
    });
  });
});

describe("who reads what the actor moves", () => {
  const G = sid(7);
  /** P, for its person alone, under G, which others read. */
  const nested = (sql: Sql) => {
    seedThread(sql, G, "usr_a", {}, "org");
    seedThread(sql, T, "usr_a", {}, "member:usr_a");
    seedThread(sql, U, "usr_a", {}, "member:usr_a");
    value(send(sql, A, "thread.place", { sid: T, parent: G }));
  };

  it("counts the threads above the one it goes under", async () => {
    await withOrg((sql) => {
      nested(sql);
      const id = say(sql, { from: undefined });
      expect(edited(sql, [{ thread: U, under: T }], id)).toMatchObject({ op: null, answered: true, items: [{ result: "offered" }] });
      expect(session(sql, U).parent_session).toBeNull();
      expect(route(sql, id).edit!.offers[0]!.what).toContain("which changes who can read them");
    });
  });

  it("asks before words go to a thread under one others read, and starts none there", async () => {
    await withOrg((sql) => {
      nested(sql);
      const id = say(sql, { from: undefined });
      value(answer(sql, id, { to: T }));
      expect(route(sql, id)).toMatchObject({ state: "confirm", to: T });
      const other = say(sql, { from: undefined });
      value(answer(sql, other, { under: T }));
      expect(session(sql, route(sql, other).to!)).toMatchObject({ parent_session: null, audience: "member:usr_a" });
    });
  });

  it("offers to put a shared thread under a private one, whose Doc its readers would read", async () => {
    await withOrg((sql) => {
      nested(sql);
      seedThread(sql, sid(3), "usr_a", {}, "org");
      expect(edited(sql, [{ thread: sid(3), under: U }], say(sql, { from: undefined })).items[0]!.result).toBe("offered");
      // And one that has a shared thread under it.
      value(send(sql, A, "thread.place", { sid: sid(3), parent: U }));
      seedThread(sql, sid(4), "usr_a", {}, "member:usr_a");
      expect(edited(sql, [{ thread: U, under: sid(4) }], say(sql, { from: undefined })).items[0]!.result).toBe("offered");
    });
  });

  it("does not let an agent under a shared thread read where its words came from, nor one moved there since", async () => {
    await withOrg((sql) => {
      nested(sql);
      const S = sid(3);
      seedThread(sql, S, "usr_a", {}, "member:usr_a");
      const first = say(sql, { from: { sid: S, seq: 1 } });
      value(answer(sql, first, { to: T }));
      value(send(sql, A, "route.confirm", { opId: first }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);

      seedThread(sql, sid(4), "usr_a", {}, "member:usr_a");
      value(send(sql, A, "thread.place", { sid: sid(4), parent: U }));
      value(answer(sql, say(sql, { from: { sid: S, seq: 1 } }), { to: sid(4) }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toHaveLength(1);
      value(send(sql, A, "thread.place", { sid: U, parent: G }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
    });
  });
});

describe("work.edit, unasked", () => {
  it("only puts a thread nobody has placed under another, and not again once undone", async () => {
    await withOrg((sql) => {
      for (const s of [T, U, sid(3), sid(4)]) fromSlack(sql, s);
      for (const s of [U, sid(3)]) begins(sql, s);
      const { op, items } = edited(sql, [{ thread: U, under: T, title: "Mine", earlier: true, done: true }]);
      expect(items.map((i) => [i.change, i.result, i.reason])).toEqual([["under", "applied", undefined], ["title", "refused", "not_asked"], ["earlier", "refused", "not_asked"], ["done", "refused", "not_asked"]]);
      expect(session(sql, U)).toMatchObject({ parent_session: T, placed_by: `agent:${actorId(sql)}` });
      expect(edited(sql, [{ thread: U, under: sid(3) }]).items[0]!.reason).toBe("not_yours_to_place");
      value(send(sql, A, "undo", { opId: op }));
      expect(edited(sql, [{ thread: U, under: T }]).items[0]!.reason).toBe("not_yours_to_place");
      value(send(sql, A, "thread.place", { sid: sid(3), parent: T }));
      value(send(sql, A, "thread.place", { sid: sid(3), parent: null }));
      expect(edited(sql, [{ thread: sid(3), under: T }]).items[0]!.reason).toBe("not_yours_to_place");
      // One that did not just begin has always been where its person left it.
      expect(edited(sql, [{ thread: sid(4), under: T }]).items[0]!.reason).toBe("not_yours_to_place");
    });
  });

  it("leaves one its person was asked to have at the top level", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      fromSlack(sql, U);
      begins(sql, U);
      expect(edited(sql, [{ thread: U, under: null }], say(sql)).items[0]!.reason).toBe("already");
      expect(edited(sql, [{ thread: U, under: T }]).items[0]!.reason).toBe("not_yours_to_place");
    });
  });

  it("puts nothing where more people read it", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "org");
      seedThread(sql, U, "usr_a", {}, "member:usr_a", "slack");
      begins(sql, U);
      expect(edited(sql, [{ thread: U, under: T }])).toMatchObject({ op: null, items: [{ reason: "changes_who_reads" }] });
      expect(proposals(sql)).toEqual([]);
    });
  });
});

describe("what it may touch otherwise", () => {
  it("reads every thread of its person's, and nothing of another's; changes none but by its own tools", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      seedThread(sql, U, "usr_b", {}, "org");
      say(sql);
      const me = agent(actorId(sql));
      expect(reach(sql, me, session(sql, T) as never)).toBe("arrange");
      expect(reach(sql, me, session(sql, U) as never)).toBeNull();
      expect(accessOf(sql, T)!.readers).toContain(`agent:${actorId(sql)}`);
      expect(accessOf(sql, U)!.readers).not.toContain(`agent:${actorId(sql)}`);
      expect((overview(sql, me).threads as { id: string }[]).map((t) => t.id)).toEqual([T]);
      for (const [name, args] of [["thread.done", {}], ["thread.rename", { title: "Mine" }], ["thread.place", { parent: null }]] as const) expect(send(sql, me, name, { sid: T, ...args })).toHaveProperty("error");
      for (const patch of [{ title: "Mine" }, { archived: true }, { metadata: { a: "b" } }]) expect(patchSession(sql, Date.now(), me, T, patch as never)).toMatchObject({ ok: false });
      expect(session(sql, T)).toMatchObject({ title: null, done_at: null });
    });
  });
});

describe("a thread that begins elsewhere", () => {
  const begun = (sql: Sql) => begunOf(sql, "usr_a").rows.map((r) => r.sessionId);

  it("is told to the person's actor, once, with its first words", async () => {
    await withOrg((sql) => {
      fromSlack(sql, T);
      fromSlack(sql, U);
      begins(sql, T);
      begins(sql, T);
      const { actor, rows } = begunOf(sql, "usr_a");
      expect(actor).toBe(actorId(sql));
      expect(rows).toEqual([{ sessionId: T, epoch: 1, seq: 7 }]);
      expect(sql.exec("SELECT 1 FROM _owed WHERE call = 'Actor.began'")).toHaveLength(1);
      const text = begunText(sql, rows[0]!, { data: { input: "Fix the login page" } })!;
      expect(begunTurn(sql, "usr_a", [text])).toMatch(new RegExp(`${T}[^]*Fix the login page[^]*${U}`));
      // Placed meanwhile: nothing to say.
      value(send(sql, A, "thread.place", { sid: T, parent: U }));
      expect(begunText(sql, rows[0]!, { data: { input: "Fix the login page" } })).toBeNull();
    });
  });

  it("is told in more than one turn when many begin, none of them twice", async () => {
    await withOrg((sql) => {
      const all = Array.from({ length: 25 }, (_, i) => sid(i + 10));
      for (const s of all) {
        fromSlack(sql, s);
      }
      for (const s of all) begins(sql, s);
      const first = begun(sql);
      expect(first.length).toBeLessThan(25);
      sql.exec("DELETE FROM _owed WHERE call = 'Actor.began'");
      transact(sql, Date.now(), () => begunTold(sql, "usr_a", first, Date.now()));
      expect(sql.exec("SELECT 1 FROM _owed WHERE call = 'Actor.began'")).toHaveLength(1);
      expect([...first, ...begun(sql)].sort()).toEqual(all);
      // Told of already, and still its to place.
      expect(edited(sql, [{ thread: first[0]!, under: first[1]! }]).items[0]!.result).toBe("applied");
    });
  });

  it("is nothing to it when it is alone, a program's, an agent's, placed, a Slack person's with no account, or not new", async () => {
    await withOrg((sql) => {
      fromSlack(sql, T);
      begins(sql, T); // no other thread it could go under
      expect(sql.exec("SELECT 1 FROM actor")).toEqual([]);
      fromSlack(sql, U);
      begins(sql, T); // it ran before
      begins(sql, U, `agent:${T}`);
      fromSlack(sql, sid(3));
      value(send(sql, A, "thread.place", { sid: sid(3), parent: T }));
      begins(sql, sid(3));
      seedThread(sql, sid(4));
      begins(sql, sid(4));
      for (const n of [5, 6]) fromSlack(sql, sid(n), "slack:T1:U1");
      begins(sql, sid(6), "user:slack:T1:U1");
      expect(sql.exec("SELECT 1 FROM began")).toEqual([]);
      expect(sql.exec("SELECT 1 FROM actor")).toEqual([]);
    });
  });
});

describe("an actor that cannot answer", () => {
  const news = (sql: Sql) => sql.exec("SELECT id FROM session WHERE role IS NULL").length;

  it("sends the words to a new thread at once when its turn is refused, and only those", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      const [one, two] = [say(sql), say(sql, { text: "And the logo" })];
      const entry = { id: route(sql, one).asked, error: "computer_outdated" };
      reports(sql, actorId(sql), { inbox: [entry] } as unknown as Partial<Summary>);
      expect(route(sql, one)).toMatchObject({ state: "sent", started: true, why: "Found no thread for it" });
      expect(route(sql, two).state).toBe("asking");
      reports(sql, actorId(sql), { inbox: [entry] } as unknown as Partial<Summary>);
      expect(news(sql)).toBe(2);
    });
  });

  it("does so when its turn ended with nothing said, and not when it had answered", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      seedThread(sql, U);
      const [one, two] = [say(sql), say(sql)];
      value(answer(sql, one, { to: U }));
      const ended = (id: string) => reports(sql, actorId(sql), { lastTurn: { id: route(sql, id).asked, status: "completed" } } as unknown as Partial<Summary>);
      ended(one);
      expect(route(sql, one)).toMatchObject({ to: U, started: false });
      expect(news(sql)).toBe(2);
      ended(two);
      expect(route(sql, two)).toMatchObject({ state: "sent", started: true });
    });
  });
});

describe("what a second look found", () => {
  const priv = "member:usr_a";
  const slack = (sql: Sql, id: string, channel: string) => {
    seedThread(sql, id, "usr_a", {}, priv);
    sql.exec("UPDATE session SET slack_thread_key = ?, writers = '\"members\"' WHERE id = ?", `T1:${channel}:1.2`, id);
  };

  it("asks before private words reach a Slack channel, whose thread reads nothing of where they came from; a direct message is the person's own", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_a", {}, priv);
      slack(sql, U, "C1");
      slack(sql, sid(3), "D1");
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      expect(route(sql, id)).toMatchObject({ state: "confirm", to: U });
      value(send(sql, A, "route.confirm", { opId: id }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
      const dm = say(sql);
      value(answer(sql, dm, { to: sid(3) }));
      expect(route(sql, dm).state).toBe("sent");
      expect(sql.exec("SELECT session_id FROM sent_from")).toEqual([{ session_id: sid(3) }]);
    });
  });

  it("does not let a thread read a colleague's once that is private again", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, "usr_b", {}, "org");
      seedThread(sql, U, "usr_a", {}, priv);
      value(answer(sql, say(sql), { to: U }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toHaveLength(1);
      expect(patchSession(sql, Date.now(), B, T, { access: { mode: "owner", people: [] } })).not.toHaveProperty("error");
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
    });
  });

  it("stops it too when the thread is given other writers", async () => {
    await withOrg((sql) => {
      for (const s of [T, U]) seedThread(sql, s, "usr_a", {}, priv);
      value(answer(sql, say(sql), { to: U }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toHaveLength(1);
      value(send(sql, A, "thread.writers", { sid: U, writers: ["user:usr_a", "user:usr_b"] }));
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
    });
  });

  it("keeps the source readable while other words from there stand", async () => {
    await withOrg((sql) => {
      for (const s of [T, U, sid(3)]) seedThread(sql, s);
      const [one, two] = [say(sql), say(sql, { text: "And the logout" })];
      for (const id of [one, two]) value(answer(sql, id, { to: U }));
      value(send(sql, A, "route.correct", { opId: one, to: sid(3) }));
      expect(sql.exec("SELECT 1 FROM sent_from WHERE session_id = ?", U)).toHaveLength(1);
      value(send(sql, A, "route.correct", { opId: two, to: sid(3) }));
      expect(sql.exec("SELECT 1 FROM sent_from WHERE session_id = ?", U)).toEqual([]);
    });
  });

  it("is told again of new threads when an asked message cut that turn short", async () => {
    await withOrg((sql) => {
      for (const s of [T, U]) fromSlack(sql, s);
      begins(sql, U);
      const told = begunOf(sql, "usr_a").rows.map((r) => r.sessionId);
      expect(told).toEqual([U]);
      sql.exec("DELETE FROM _owed WHERE call = 'Actor.began'");
      transact(sql, Date.now(), () => begunTold(sql, "usr_a", told, Date.now()));
      reports(sql, actorId(sql), busy);
      say(sql);
      expect(turnsOwed(sql)).toContainEqual(expect.objectContaining({ sessionId: actorId(sql), kind: "interrupt" }));
      expect(begunOf(sql, "usr_a").rows.map((r) => r.sessionId)).toEqual([U]);
      expect(sql.exec("SELECT 1 FROM _owed WHERE call = 'Actor.began'")).toHaveLength(1);
    });
  });

  it("says what went to Earlier with a thread, and why each was left; and is told in words what was undone", async () => {
    await withOrg((sql) => {
      for (const s of [T, U, sid(5)]) seedThread(sql, s);
      for (const s of [sid(3), sid(4)]) seedThread(sql, s, "usr_a", busy);
      value(send(sql, A, "thread.place", { sid: U, parent: T }));
      const id = say(sql);
      const { op } = edited(sql, [T, sid(3), sid(4)].map((thread) => ({ thread, earlier: true })), id);
      const { did, left } = route(sql, id).edit!;
      expect(did).toMatch(/^Put “.*” in Earlier with the thread under it$/);
      expect(left).toMatch(/^Left as they were: “.*” \(it is working\), “.*” \(it is working\)$/);
      value(send(sql, A, "undo", { opId: op }));
      expect(corrected(sql).at(-1)).toMatch(new RegExp(`They undid this change of yours: ${T} ".*" put in Earlier$`));
    });
  });
});
