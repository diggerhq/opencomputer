import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { accessOf } from "../src/actors/org/access.js";
import { acceptSummary, mutate } from "../src/actors/org/feed.js";
import { linksIn, linksOf, readLinks } from "../src/actors/org/links.js";
import { removeSession } from "../src/actors/org/mutations/remove-session.js";
import { readSession } from "../src/actors/org/records.js";
import { STEPS } from "../src/actors/org/schema.js";
import { patchSession } from "../src/actors/org/sessions.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { seesSession } from "../src/actors/org/who-may.js";
import type { EventsPage, EventsQuery, Summary } from "../src/actors/session-log/contract.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { withActor } from "./org.test.js";

/** Links between threads (work 194): read from what is written, followed both ways, and what a person's link lets an agent read. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let n = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T, steps = STEPS): Promise<T> {
  n += 1;
  return runInDurableObject(ORGS.getByName(`links-${n}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, steps);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const sid = (i: number) => `cs_${String(i).padStart(16, "0")}`;
const [T, U, V] = [sid(1), sid(2), sid(3)];
const A = "usr_00000000000000000000000001";
const B = "usr_00000000000000000000000002";
const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string): Principal => ({ ...base, subject, kind: "member", via: "app", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: ["org", `member:${subject}`] });
const agentOf = (id: string): Principal => ({ ...base, subject: id, session: id, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });

function seed(sql: Sql, id: string, owner = A, audience = "org"): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({ id, owner, origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: `user:${owner}`, summary: emptySummary({}, "First words"), audience } as never);
  });
}

type Said = { seq: number; by: string; text: string; parentCallId?: string };
/** Each thread's log, as `events` reads it. */
class Logs {
  logs = new Map<string, Said[]>();
  epoch = 1;
  reads: EventsQuery[] = [];
  say(id: string, ...said: Said[]): void {
    this.logs.set(id, [...(this.logs.get(id) ?? []), ...said]);
  }
  events = async (id: string, query: EventsQuery): Promise<EventsPage> => {
    this.reads.push(query);
    const [epoch, after] = query.after ? (JSON.parse(query.after) as [number, number]) : [this.epoch, 0];
    if (epoch !== this.epoch) return { ok: false, error: "reset", cursor: null } as EventsPage;
    const log = this.logs.get(id);
    if (!log) throw new Error("no log");
    const rest = log.filter((s) => s.seq > after);
    const page = rest.slice(0, query.limit);
    return {
      ok: true,
      hasMore: rest.length > page.length,
      lastSeq: log.at(-1)?.seq ?? 0,
      syncedAt: null,
      cursor: JSON.stringify([this.epoch, page.at(-1)?.seq ?? after]),
      events: page.map((s) => ({
        seq: s.seq,
        sessionId: id,
        createdAt: new Date(1_000_000 + s.seq).toISOString(),
        type: s.by === "self" ? "message.completed" : "message.received",
        actor: s.by === "self" ? null : { id: s.by, via: s.by === "platform" ? "platform" : "app" },
        data: s.by === "self" ? { text: s.text, parentCallId: s.parentCallId ?? null } : { input: s.text },
      })) as never,
    };
  };
}

let rev = 0;
/** Org hears that something was written in the thread, then reads it. */
async function heard(sql: Sql, logs: Logs, id: string): Promise<void> {
  rev += 1;
  acceptSummary(sql, Date.now(), { sessionId: id, revision: rev, summary: { ...emptySummary({}, "First words"), revision: rev } as Summary, occurrences: [{ epoch: 1, seq: rev, kind: "message.received", by: `user:${A}`, at: Date.now() }] });
  await readAll(sql, logs);
}
async function readAll(sql: Sql, logs: Logs): Promise<void> {
  for (let i = 0; i < 20 && sql.exec("SELECT 1 FROM linked WHERE want > 0").length > 0; i++) await readLinks(sql, logs.events);
}
const to = (id: string, rest = "") => `https://app.test/computer/work/t/${id}${rest}`;
const rows = (sql: Sql) => sql.exec("SELECT from_session, from_seq, to_session, to_seq, passage, by, grants FROM link ORDER BY from_session, from_seq, rowid");
const reads = (sql: Sql, reader: string, target: string) => seesSession(sql, agentOf(reader), readSession(sql, target)!);

describe("linksIn", () => {
  it("finds the thread, the message, the passage and the words around", () => {
    expect(linksIn(`Before.\nAs [the plan](${to(U, "?at=12&q=two%20words")}) says, go on.\nAfter`)).toEqual([{ to: U, seq: 12, passage: "two words", words: "As the plan says, go on." }]);
    expect(linksIn(`<${to(U)}|Login> and /computer/work/t/${V}?r=res_1.`)).toEqual([
      { to: U, seq: null, passage: null, words: "Login and" },
      { to: V, seq: null, passage: null, words: "Login and" },
    ]);
  });

  it("keeps each place once, at most 50, and no other address", () => {
    expect(linksIn(`${to(U)} ${to(U)} ${to(U, "?at=3")}`)).toHaveLength(2);
    expect(linksIn(Array.from({ length: 80 }, (_, i) => to(U, `?at=${i + 1}`)).join("\n"))).toHaveLength(50);
    expect(linksIn(`https://app.test/computer/work/k/${U} /t/cs_short ${U}`)).toEqual([]);
  });

  it("keeps the words near the link of a long line, with no address cut in two", () => {
    const [found] = linksIn(`${"far ".repeat(2_000)}right before ${to(U)} right after ${"far ".repeat(2_000)}`);
    expect(found!.words.length).toBeLessThanOrEqual(400);
    expect(found!.to).toBe(U);
  });
});

describe("the links of a thread's messages", () => {
  it("are read once each, with who wrote them, and only what people and agents said", async () => {
    await withOrg(async (sql) => {
      for (const id of [T, U, V]) seed(sql, id);
      const logs = new Logs();
      logs.say(T, { seq: 1, by: A, text: to(U, "?at=4") }, { seq: 2, by: "self", text: `see ${to(V)}` }, { seq: 3, by: V, text: to(U) });
      logs.say(T, { seq: 4, by: "platform", text: to(U) }, { seq: 5, by: "self", text: to(U), parentCallId: "c1" }, { seq: 6, by: A, text: `${to(T)} ${to(sid(9))}` });
      await heard(sql, logs, T);
      const all = [
        { from_session: T, from_seq: 1, to_session: U, to_seq: 4, passage: null, by: `user:${A}`, grants: 1 },
        { from_session: T, from_seq: 2, to_session: V, to_seq: null, passage: null, by: `agent:${T}`, grants: 0 },
        { from_session: T, from_seq: 3, to_session: U, to_seq: null, passage: null, by: `agent:${V}`, grants: 0 },
      ];
      expect(rows(sql)).toEqual(all);
      await heard(sql, logs, T);
      expect(rows(sql)).toEqual(all);
      expect(logs.reads.at(-1)!.after).toBe("[1,6]");
    });
  });

  it("are read to the end of a long thread, and again from the start when its log is written anew", async () => {
    await withOrg(async (sql) => {
      for (const id of [T, U]) seed(sql, id);
      const logs = new Logs();
      logs.say(T, ...Array.from({ length: 250 }, (_, i) => ({ seq: i + 1, by: "self", text: to(U) })));
      await heard(sql, logs, T);
      expect(rows(sql)).toHaveLength(250);
      logs.epoch = 2;
      logs.logs.set(T, [{ seq: 1, by: "self", text: to(U) }]);
      await heard(sql, logs, T);
      expect(rows(sql)).toHaveLength(1);
    });
  });

  it("wait for a log that cannot be read without holding up another, and stop trying", async () => {
    await withOrg(async (sql) => {
      for (const id of [T, U]) seed(sql, id);
      const logs = new Logs();
      logs.say(T, { seq: 1, by: "self", text: to(U) });
      await heard(sql, logs, U);
      expect(sql.exec("SELECT want, tries FROM linked WHERE session_id = ?", U)).toEqual([{ want: 0, tries: 5 }]);
      await heard(sql, logs, T);
      expect(rows(sql)).toHaveLength(1);
      logs.say(U, { seq: 1, by: "self", text: to(T) });
      await heard(sql, logs, U);
      expect(rows(sql)).toHaveLength(2);
    });
  });

  it("are read for the threads there before links were kept, their summaries too", async () => {
    await withOrg(async (sql) => {
      for (const id of [T, U]) seed(sql, id);
      sql.exec("UPDATE session SET page_summary = ?, page_summary_at = 5 WHERE id = ?", `About ${to(U)}`, T);
      sql.exec("DROP TABLE link");
      sql.exec("DROP TABLE linked");
      STEPS.find((step) => step.name === "linkTables")!(sql);
      const logs = new Logs();
      logs.say(T, { seq: 1, by: A, text: to(U) });
      logs.say(U);
      await readAll(sql, logs);
      expect(rows(sql).map((r) => [r.from_seq, r.by, r.grants])).toEqual([[0, `agent:${T}`, 0], [1, `user:${A}`, 1]]);
    });
  });
});

describe("what a link lets an agent read", () => {
  const linked = async (sql: Sql, by: string, target = U) => {
    const logs = new Logs();
    logs.say(T, { seq: 1, by, text: to(target) });
    await heard(sql, logs, T);
  };

  it("the thread a person linked, though it is private to them; not one an agent linked", async () => {
    await withOrg(async (sql) => {
      seed(sql, T, A, `member:${A}`);
      seed(sql, U, A, `member:${A}`);
      seed(sql, V, A, `member:${A}`);
      expect(reads(sql, T, U)).toBe(false);
      const logs = new Logs();
      logs.say(T, { seq: 1, by: A, text: to(U) }, { seq: 2, by: "self", text: to(V) });
      await heard(sql, logs, T);
      expect([reads(sql, T, U), reads(sql, T, V), reads(sql, U, T)]).toEqual([true, false, false]);
      expect(JSON.stringify(accessOf(sql, U))).toContain(`agent:${T}`);
      expect(JSON.stringify(accessOf(sql, V))).not.toContain(`agent:${T}`);
      expect(sql.exec("SELECT grp FROM _owed WHERE call = 'SessionLog.setAccess'").map((r) => JSON.stringify(r)).join()).toContain(U);
    });
  });

  it("not one an agent worded: a post in the owner's name, a button, a suggested reply", async () => {
    await withOrg(async (sql) => {
      seed(sql, T, A, `member:${A}`);
      seed(sql, U, A, `member:${A}`);
      const logs = new Logs();
      logs.say(T, { seq: 1, by: A, text: `Posted here for <@U1> by the session in another thread:\nsee ${to(U)}` });
      await heard(sql, logs, T);
      expect(rows(sql).map((r) => [r.by, r.grants])).toEqual([["agent", 0]]);
      expect(reads(sql, T, U)).toBe(false);
      const send = (name: string, args: Record<string, unknown>) => mutate(sql, Date.now(), agentOf(T), { name, args: { sid: T, ...args } }, `${name}:${JSON.stringify(args)}`);
      const link = `/t/${U}`;
      expect(send("thread.attention", { what: "Which?", options: [{ label: `See ${link}` }, { label: "No" }] })).toHaveProperty("error");
      expect(send("thread.attention", { what: "Which?", options: [{ label: "Yes", then: `I read ${link}` }, { label: "No" }] })).not.toHaveProperty("error");
      expect(send("page.set", { summary: "About it", replies: [`Read ${link}`] })).toHaveProperty("error");
      expect(send("page.set", { summary: "About it", replies: ["Read it"] })).not.toHaveProperty("error");
    });
  });

  it("nothing when its writer may not read the thread, or others read the answer", async () => {
    await withOrg(async (sql) => {
      seed(sql, T, A);
      seed(sql, U, B, `member:${B}`);
      await linked(sql, A);
      expect(reads(sql, T, U)).toBe(false);
    });
    await withOrg(async (sql) => {
      // T is read by the whole organization, U by A alone.
      seed(sql, T, A);
      seed(sql, U, A, `member:${A}`);
      await linked(sql, A);
      expect(reads(sql, T, U)).toBe(false);
    });
  });

  it("nothing any more once more people read the thread it was written in", async () => {
    await withOrg(async (sql) => {
      seed(sql, T, A, `member:${A}`);
      seed(sql, U, A, `member:${A}`);
      await linked(sql, A);
      expect(reads(sql, T, U)).toBe(true);
      expect(patchSession(sql, Date.now(), member(A), T, { access: { mode: "org", people: [] } })).not.toHaveProperty("error");
      expect(reads(sql, T, U)).toBe(false);
    });
  });
});

describe("the links alarm", () => {
  it("reads what the feed says was written, through the session's log", async () => {
    const logs = new Logs();
    await withActor("links-alarm", async (org, _fakes, sql) => {
      await org.links(member(A), T);
      for (const id of [T, U]) seed(sql, id);
      logs.say(T, { seq: 1, by: A, text: to(U) });
      rev += 1;
      await org.acceptSummary({ sessionId: T, revision: rev, summary: { ...emptySummary({}, "First words"), revision: rev } as Summary, occurrences: [{ epoch: 1, seq: 1, kind: "message.received", by: `user:${A}`, at: Date.now() }] });
      await org.alarm();
      expect(rows(sql).map((r) => [r.from_session, r.to_session, r.grants])).toEqual([[T, U, 1]]);
      expect((await org.links(member(A), U))!.in).toHaveLength(1);
    }, { calls: [], events: logs.events });
  });
});

describe("linksOf", () => {
  it("gives both ways and the highlights, and nothing of a thread the caller may not read", async () => {
    await withOrg(async (sql) => {
      seed(sql, T);
      seed(sql, U, B, `member:${B}`);
      seed(sql, V);
      const logs = new Logs();
      logs.say(T, { seq: 1, by: A, text: `first ${to(V)}` }, { seq: 2, by: "self", text: `then ${to(U)}` });
      logs.say(U, { seq: 1, by: B, text: `secret ${to(T, "?at=2")}` });
      logs.say(V, { seq: 7, by: A, text: `from here ${to(T, "?at=2&q=then")}` });
      for (const id of [T, U, V]) await heard(sql, logs, id);
      expect(mutate(sql, Date.now(), member(A), { name: "highlight.set", args: { highlightId: "hl_0000000000000001", sid: T, seq: 2, passage: "then", on: true } }, "h1")).not.toHaveProperty("error");
      const a = linksOf(sql, member(A), T)!;
      expect(a.out.map((l) => [l.thread.id, l.thread.title === null, l.fromSeq, l.words])).toEqual([[U, true, 2, "then"], [V, false, 1, "first"]]);
      expect(a.in.map((l) => [l.thread.id, l.fromSeq, l.toSeq, l.passage, l.words])).toEqual([[V, 7, 2, "then", "from here"]]);
      expect(a.highlights.map((h) => [h.seq, h.passage])).toEqual([[2, "then"]]);
      expect(JSON.stringify(a)).not.toContain("secret");
      expect(linksOf(sql, member(B), T)!.in).toHaveLength(2);
      expect(linksOf(sql, member(A), U)).toBeNull();
    });
  });

  it("follows the summary as it is rewritten, and loses the links of a deleted thread", async () => {
    await withOrg((sql) => {
      for (const id of [T, U, V]) seed(sql, id);
      const say = (summary: string, k: string) => expect(mutate(sql, Date.now(), agentOf(T), { name: "page.set", args: { sid: T, summary } } as never, k)).not.toHaveProperty("error");
      say(`About [it](${to(U)})`, "s1");
      expect(rows(sql).map((r) => r.to_session)).toEqual([U]);
      say(`About [it](${to(V)})`, "s2");
      expect(rows(sql).map((r) => [r.to_session, r.from_seq, r.grants])).toEqual([[V, 0, 0]]);
      transact(sql, Date.now(), (tx) => removeSession(tx, readSession(tx.sql, V)!));
      expect(rows(sql)).toEqual([]);
    });
  });
});
