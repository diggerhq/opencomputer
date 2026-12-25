import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { Summary } from "../src/actors/session-log/contract.js";
import type { MutateReply, MutateRequest, SummaryPub } from "../src/actors/org/contract.js";
import { STEPS } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { removeSession } from "../src/actors/org/mutations/remove-session.js";
import { readSession } from "../src/actors/org/records.js";
import { createSession, listSessions, patchSession } from "../src/actors/org/sessions.js";
import { acceptSummary, feed, mutate } from "../src/actors/org/feed.js";
import { heardOf, heardText, routesDue, type RouteArgs } from "../src/actors/org/actor.js";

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
const turnsOwed = (sql: Sql) =>
  sql
    .exec<{ call: string; body: string }>("SELECT call, body FROM _owed ORDER BY n")
    .filter((r) => r.call === "SessionLog.accept")
    .map((r) => JSON.parse(r.body) as { sessionId: string; kind: string; body: { input?: string; ifBusy?: string; turnId?: string }; principal?: Principal; cause?: string });
const session = (sql: Sql, s: string) => sql.exec<Record<string, unknown>>("SELECT * FROM session WHERE id = ?", s)[0]!;
const on = (sql: Sql, who = "usr_a") => value(send(sql, member(who), "pref.set", { key: "actor", value: true }));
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

/** The thread's log says how it is. */
const reports = (sql: Sql, id: string, summary: Partial<Summary>) => {
  rev += 1;
  acceptSummary(sql, Date.now(), { sessionId: id, revision: rev, summary: { ...emptySummary({}, "First words"), ...summary, revision: rev } as Summary, occurrences: [] });
};

describe("say", () => {
  it("is refused to a person whose actor is off", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      expect(refusal(send(sql, A, "say", { text: "x" }))).toMatchObject({ code: "refused", reason: "actor_off" });
      expect(sql.exec("SELECT 1 FROM actor")).toEqual([]);
    });
  });

  it("asks the person's actor, with the words, the source and their threads only", async () => {
    await withOrg((sql) => {
      on(sql);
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
      on(sql, "usr_b");
      seedThread(sql, T, "usr_a", {}, "member:usr_a");
      expect(refusal(send(sql, B, "say", { text: "x", from: { sid: T } })).code).toBe("not_found");
    });
  });
});

describe("the actor is hidden", () => {
  it("is in no list or feed, its own person's included", async () => {
    await withOrg((sql) => {
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
      for (const s of [T, U, sid(3)]) seedThread(sql, s);
      const id = say(sql);
      value(answer(sql, id, { to: U }));
      const { turnId } = route(sql, id);
      value(send(sql, A, "route.correct", { opId: id, to: sid(3) }));
      expect(turnsOwed(sql)).toContainEqual(expect.objectContaining({ sessionId: U, kind: "cancel", body: { turnId } }));
      expect(turnsOwed(sql).filter((t) => t.sessionId === sid(3))[0]).toMatchObject({ body: { input: "Also fix the login page" } });
      expect(sql.exec("SELECT session_id FROM sent_from")).toEqual([{ session_id: sid(3) }]);
      expect(heardOf(sql, "usr_a").rows[0]!.note).toContain("corrected");
    });
  });

  it("only cancels what a thread at work has not come to, and tells its agent if it had after all", async () => {
    for (const [then, told] of [["cancelled", 0], ["running", 1]] as const) {
      await withOrg((sql) => {
        on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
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
      on(sql);
      seedThread(sql, T, "usr_b", {}, "org");
      sql.exec("UPDATE session SET writers = ? WHERE id = ?", JSON.stringify("members"), T);
      const id = say(sql);
      value(answer(sql, id, {}));
      value(send(sql, A, "route.correct", { opId: id, to: T }));
      expect(route(sql, id)).toMatchObject({ state: "sent", to: T, started: false });
    });
  });
});

describe("what it overhears", () => {
  const said = (sql: Sql, by = "user:usr_a") => {
    const pub: SummaryPub = { sessionId: T, revision: 5, summary: { ...emptySummary({}, "First words"), revision: 5 } as Summary, occurrences: [{ epoch: 1, seq: 7, kind: "message.received", by, at: Date.now() }] };
    acceptSummary(sql, Date.now(), pub);
  };
  it("is the person's messages, only while it is on", async () => {
    await withOrg((sql) => {
      seedThread(sql, T);
      said(sql);
      expect(heardOf(sql, "usr_a").rows).toEqual([]);
    });
    await withOrg((sql) => {
      on(sql);
      seedThread(sql, T);
      said(sql);
      const { actor, rows } = heardOf(sql, "usr_a");
      expect(actor).toBe(actorId(sql));
      expect(rows).toEqual([expect.objectContaining({ sessionId: T, epoch: 1, seq: 7 })]);
      expect(heardText(sql, rows[0]!, { data: { input: "Hello" } })).toContain("Hello");
    });
  });
  it("is no agent's message", async () => {
    await withOrg((sql) => {
      on(sql);
      seedThread(sql, T);
      said(sql, `agent:${U}`);
      expect(heardOf(sql, "usr_a").rows).toEqual([]);
    });
  });
});

describe("what it does unasked", () => {
  it("links two threads, which the person undoes and it does not repeat", async () => {
    await withOrg((sql) => {
      on(sql);
      seedThread(sql, T);
      seedThread(sql, U);
      say(sql);
      const me = agent(actorId(sql));
      const { op } = value<{ op: string }>(send(sql, me, "link.add", { sid: T, to: U, why: "Both change the login page" }));
      value(send(sql, A, "undo", { opId: op }));
      expect(heardOf(sql, "usr_a").rows[0]!.note).toContain("undid");
      expect(refusal(send(sql, me, "link.add", { sid: U, to: T, why: "again" }))).toMatchObject({ reason: "linked" });
      expect(refusal(send(sql, agent(T), "link.add", { sid: T, to: U, why: "x" })).code).toBe("not_found");
    });
  });

  it("places a thread nobody placed, and none that a person did; and cannot say Done", async () => {
    await withOrg((sql) => {
      on(sql);
      for (const s of [T, U, sid(3)]) seedThread(sql, s);
      say(sql);
      const me = agent(actorId(sql));
      value(send(sql, me, "thread.place", { sid: U, parent: T }));
      expect(session(sql, U).parent_session).toBe(T);
      value(send(sql, A, "thread.place", { sid: sid(3), parent: T }));
      expect(refusal(send(sql, me, "thread.place", { sid: sid(3), parent: null })).reason).toBe("user_set");
      expect(send(sql, me, "thread.done", { sid: U })).toHaveProperty("error");
      expect(send(sql, me, "thread.rename", { sid: U, title: "Mine" })).toHaveProperty("error");
    });
  });
});
