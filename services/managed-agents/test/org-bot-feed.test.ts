import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import type { OrgOut } from "../src/actors/org/out.js";
import type { MutateReply, SummaryOccurrence, SummaryPub } from "../src/actors/org/contract.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { conversationId, personKey } from "../src/actors/org/conversations.js";
import { readSession } from "../src/actors/org/records.js";
import { platformNeed } from "../src/actors/org/needs.js";
import { acceptSummary, mutate } from "../src/actors/org/feed.js";
import { FEED_TYPES_MAX, feedCursor, feedEnd, feedOf, type BotEvent, type FeedPage, type Sees } from "../src/actors/org/bot-feed.js";
import { HANDUP_CAUSE, HANDUP_CHARS, HANDUP_OPENING, HANDUP_QUIET_MS, HANDUP_RETRY_MS, beginHandUp, handUpId, retryHandUp, settleHandUp } from "../src/actors/org/hand-up.js";

/**
 * A bot's feed and the hand-up to its own thread (design 028 3.4, 4.2, 6.1, 7.3), on a real Org object with its
 * calls out replaced: the contract slice D's route and the self's turns rest on.
 */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
const sid = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const [BOT, TALK, TALK2, WORK, PLAIN, OTHER] = [sid(1), sid(2), sid(3), sid(4), sid(5), sid(6)];
const PERSON = "user:usr_p";

type Entry = { id: string; kind: string; body: { input?: string; entryId?: string }; cause?: string; state: "waiting" | "delivered" | "refused"; error?: { code: string; message: string }; n?: number; named?: boolean };

class World {
  /** What the self's log holds, by entry id: what it took, in order. */
  held: Entry[] = [];
  /** The dismisses the self's log took; `named`: it found a refused entry and removed it. */
  dismisses: Entry[] = [];
  /** Admissions so far: each entry taken has its own number, as the log's rows do. */
  admitted = 0;
  /** As the real log: `accept` answers `waiting`, and the runner's answer comes after, with `runs`. */
  late = false;
  /** An older log: its refused answer names no admission. */
  old = false;
  /** Every call of `accept` on the self's log. */
  tries = 0;
  /** The next answers of the self's log: `before` fails without taking the entry, `after` takes it and loses the answer. */
  lose: ("before" | "after")[] = [];
  /** What the self's runner does with an entry the log takes: takes it as a turn at once, leaves it waiting, or refuses it with this code. */
  runner: "takes" | "waits" | "queue_full" | "invalid_request" = "takes";
  /** The self's log answers every `accept` with this instead. */
  gone: "not_found" | "forbidden" | "inbox_full" | null = null;
  private revision = 1;
  private seq = 0;
  constructor(
    readonly org: OrgDurableObject,
    readonly sql: Sql,
  ) {}

  seed(id: string, over: { bot?: boolean; parent?: string; key?: string; by?: string } = {}): void {
    transact(this.sql, Date.now(), (tx) => {
      tx.addSession({ id, owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: over.by ?? "user:usr_a", summary: emptySummary({}, null), ...(over.bot ? { bot: true } : {}), ...(over.parent ? { parentSession: over.parent } : {}) });
    });
    if (over.key) this.sql.exec("UPDATE session SET conversation_key = ? WHERE id = ?", over.key, id);
  }
  /** A session's log reports occurrences; `ago`: how long ago they happened. */
  reports(sessionId: string, occurrences: Partial<SummaryOccurrence>[], ago = 0): SummaryPub {
    this.revision += 1;
    const at = Date.now() - ago;
    const pub: SummaryPub = {
      sessionId,
      revision: this.revision,
      summary: { ...emptySummary({}, null), revision: this.revision },
      occurrences: occurrences.map((o) => ({ epoch: 1, seq: (this.seq += 1), kind: "message.received", by: PERSON, at, cause: "person", ...o })),
    };
    expect(acceptSummary(this.sql, Date.now(), pub).accepted).toBe(true);
    return pub;
  }
  says(sessionId: string, text: string, ago = 0, messageId = `tn_${(this.seq + 1).toString().padStart(12, "0")}`): string {
    this.reports(sessionId, [{ kind: "message.received", text, messageId, turnId: messageId }], ago);
    return messageId;
  }
  replies(sessionId: string, text: string, ago = 0): void {
    this.reports(sessionId, [{ kind: "turn.completed", by: "agent", said: 1, text, personIn: 1 }], ago);
  }
  rows(bot = BOT): { n: number; type: string; session_id: string; key: string; data: string; unasked: number | null }[] {
    return this.sql.exec("SELECT n, type, session_id, key, data, unasked FROM bot_event WHERE bot = ? ORDER BY n", bot);
  }
  types(bot = BOT): string[] {
    return this.rows(bot).map((r) => r.type);
  }
  self(): { told: number | null; telling: number | null } {
    return this.sql.exec<{ told: number | null; telling: number | null }>("SELECT told, telling FROM session WHERE id = ?", BOT)[0]!;
  }
  handUpsOwed(): { at: number; body: string }[] {
    return this.sql.exec("SELECT at, body FROM _owed WHERE call = 'Bot.handUp' ORDER BY n");
  }
  /** Send what is owed, whatever its time; what failed is left owed. */
  async drain(): Promise<void> {
    this.sql.exec("UPDATE _owed SET at = 0");
    await this.org.drain().catch(() => undefined);
  }
  /** The self's runner takes what waits in its inbox. */
  runs(): void {
    for (const e of this.held) if (e.state === "waiting") e.state = "delivered";
  }
  /** The self's log sends its summary: its inbox is what waits and what was refused. */
  selfSummary(): void {
    this.revision += 1;
    const inbox = this.held.filter((e) => e.state !== "delivered").map((e) => ({ id: e.id, kind: e.kind, by: "platform", at: new Date().toISOString(), text: "", error: e.state === "refused" ? e.error!.code : null }));
    expect(acceptSummary(this.sql, Date.now(), { sessionId: BOT, revision: this.revision, summary: { ...emptySummary({}, null), revision: this.revision, inbox } as never, occurrences: [] }).accepted).toBe(true);
  }
  /** The log's drain in `late`: the runner answers each entry that waits, as `runner` says. */
  answers(): void {
    for (const e of this.held.filter((e) => e.state === "waiting")) {
      if (this.runner === "waits") continue;
      const refused = this.runner !== "takes";
      e.state = refused ? "refused" : "delivered";
      if (refused) e.error = { code: this.runner, message: "" };
    }
  }
  handUps(): Entry[] {
    return this.held.filter((e) => e.cause === HANDUP_CAUSE);
  }
}

/** A reader that sees every session. */
const ALL: Sees = { sql: "1", args: [] };
const feedAll = (sql: Sql, bot: string, q: Parameters<typeof feedOf>[2]): FeedPage => feedOf(sql, bot, q, ALL);

let made = 0;
async function world(fn: (w: World) => Promise<void> | void): Promise<void> {
  made += 1;
  await runInDurableObject(ORGS.getByName(`bot-feed-${made}-${Math.random()}`), async (instance, state) => {
    const org = instance as unknown as OrgDurableObject;
    const sql = sqlOf(state.storage);
    await org.forHost("org_t").catch(() => undefined);
    sql.exec("UPDATE meta SET org = 'org_t'");
    const w = new World(org, sql);
    const nothing = async () => undefined as never;
    const out: OrgOut = {
      computer: () => ({ bindMachine: nothing, start: nothing, stop: nothing, setAccess: nothing, setSurfaces: nothing, changed: nothing, accessCarry: async () => ({ accessDefault: null, apiAccessDefault: null }), botGrants: async () => [], grantsOfBots: async () => ({}), repositoryForBot: async () => null, givableToBot: async () => null, putBotGrant: async () => ({ grants: [], changes: [] }), removeBotGrant: async () => ({ grants: [], changes: [] }), endBot: nothing, gitHubIdentityChanged: async () => ({}) }),
      log: (id) => ({
        setAccess: nothing,
        destroy: nothing,
        events: async () => ({ ok: false, code: "not_found" }) as never,
        accept: async (_p, entry) => {
          if (id !== BOT) return { ok: true, id: entry.id, duplicate: false, outcome: { state: "waiting" } } as never;
          w.tries += 1;
          if (w.gone) return { ok: false, code: w.gone } as never;
          const how = w.lose.shift();
          if (how === "before") throw new Error("lost before admission");
          if (entry.kind === "dismiss") {
            // As SessionLog.accept: one of an id it holds is a duplicate; one naming a refused entry removes it; the
            // platform's naming none is done too, and nothing goes to the host.
            const before = w.dismisses.find((e) => e.id === entry.id);
            if (before) return { ok: true, id: entry.id, duplicate: true, outcome: { state: before.state } } as never;
            const { entryId, admission } = entry.body as { entryId?: string; admission?: number };
            const it = (e: Entry) => e.id === entryId && e.state === "refused" && (admission === undefined || e.n === admission);
            const named = w.held.some(it);
            w.held = w.held.filter((e) => !it(e));
            w.dismisses.push({ ...(entry as Entry), state: "delivered", named });
            return { ok: true, id: entry.id, duplicate: false, outcome: { state: "delivered", result: null } } as never;
          }
          let same = w.held.find((e) => e.id === entry.id);
          // As SessionLog.accept: other text under a held id is a conflict, but for a hand-up, which is its range's one entry.
          if (same && JSON.stringify(same.body) !== JSON.stringify(entry.body) && !(same.cause === HANDUP_CAUSE && entry.cause === HANDUP_CAUSE)) return { ok: false, code: "idempotency_conflict" } as never;
          const duplicate = same !== undefined;
          if (!same) {
            const refused = w.runner === "queue_full" || w.runner === "invalid_request";
            same = { ...(entry as Entry), n: (w.admitted += 1), state: w.late || w.runner === "waits" ? "waiting" : refused ? "refused" : "delivered", ...(refused && !w.late ? { error: { code: w.runner, message: "" } } : {}) };
            w.held.push(same);
          }
          if (how === "after") throw new Error("lost after admission");
          const outcome = same.state === "refused" ? { state: "refused", error: same.error, ...(w.old ? {} : { n: same.n }) } : same.state === "delivered" ? { state: "delivered", result: null } : { state: "waiting" };
          return { ok: true, id: entry.id, duplicate, outcome } as never;
        },
      }),
      slack: () => ({ announce: async () => ({ threadKey: "T1:C1:1.2" }), notify: nothing, sessionGone: nothing, dropBotApp: async () => ({ ok: true }), botsInSlack: async () => ({}), askOwner: nothing }),
      live: () => ({ publish: async () => ({ head: "" }) }),
      created: nothing,
      installationIndexed: nothing,
      boardRepository: async () => null,
      account: () => null,
      attachments: () => null,
      members: async (people) => people,
      fetch: (url, init) => fetch(url, init),
    };
    org.out = out;
    w.seed(BOT, { bot: true });
    // Its owner's conversation makes it one the hourly pass has nothing to do for (`convertBots`).
    w.seed(conversationId(BOT, personKey("usr_a")), { parent: BOT, key: personKey("usr_a") });
    w.seed(TALK, { parent: BOT, key: "support:1" });
    w.seed(TALK2, { parent: BOT, key: "support:2" });
    w.seed(WORK, { parent: TALK });
    w.seed(PLAIN);
    try {
      await fn(w);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const page = (r: ReturnType<typeof feedOf>): FeedPage & { ok: true } => {
  if (!r.ok) throw new Error(r.code);
  return r as FeedPage & { ok: true };
};
const agent = (session: string): Principal => ({ org: "org_t", admin: false, credential: { id: "c", expiresAt: null }, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });
let sent = 0;
const send = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>): MutateReply => mutate(sql, Date.now() + (sent += 1), p, { name, args }, `${name}:${JSON.stringify(args)}`);

describe("a bot's feed: what is written", () => {
  it("carries a conversation whole, and of work beneath it only a turn's failure or stop", async () => {
    await world((w) => {
      const m = w.says(TALK, "Is the deploy out?");
      w.replies(TALK, "It is.");
      w.reports(TALK, [{ kind: "turn.completed", by: "agent", said: 0, personIn: 1 }]);
      // A silent turn no person was in is not an event; nor is what another thread wrote to the conversation.
      w.reports(TALK, [{ kind: "turn.completed", by: "agent", said: 0, personIn: 0 }, { kind: "message.received", by: "platform", text: "A report" }]);
      w.reports(TALK, [{ kind: "turn.failed", by: "agent", personIn: 0, text: "Half a", error: JSON.stringify({ code: "agent_failed", message: "boom" }) }]);
      w.reports(TALK, [{ kind: "message.withdrawn", messageId: m }, { kind: "message.withdrawn", messageId: "tn_unknown00000" }]);
      w.reports(WORK, [{ kind: "message.received", text: "to the work thread" }, { kind: "turn.completed", by: "agent", said: 1, text: "Done.", personIn: 0 }, { kind: "turn.cancelled", by: "agent", personIn: 0 }]);
      w.reports(BOT, [{ kind: "turn.completed", by: "agent", said: 1, text: "Noted.", personIn: 0 }, { kind: "turn.failed", by: "agent", personIn: 0 }]);

      expect(w.rows().map((r) => [r.session_id, r.type])).toEqual([
        [TALK, "message.received"],
        [TALK, "message.sent"],
        [TALK, "turn.silent"],
        [TALK, "turn.failed"],
        [TALK, "message.withdrawn"],
        [WORK, "turn.cancelled"],
        [BOT, "turn.failed"],
      ]);
      const events = page(feedAll(w.sql, BOT, {})).events;
      expect(events[0]).toMatchObject({ type: "message.received", conversation: "support:1", sessionId: TALK, actor: PERSON, turnId: m, data: { messageId: m, text: "Is the deploy out?", truncated: false } });
      expect(events[0]!.id).toMatch(/^ev_[0-9a-z]{20}$/);
      expect(events[1]!.data).toEqual({ text: "It is.", truncated: false, unasked: false });
      expect(events[2]!.data).toEqual({});
      expect(events[3]!.data).toEqual({ error: { code: "agent_failed", message: "boom" }, text: "Half a", truncated: false, unasked: true });
      // `conversation` is the key of the conversation an event happened in: none for work, none for the bot's own thread.
      expect(events[5]).toMatchObject({ conversation: null, sessionId: WORK });
      expect(events[6]).toMatchObject({ conversation: null, sessionId: BOT });
    });
  });

  it("writes a fact once, however often its log says it", async () => {
    await world((w) => {
      const pub = w.reports(TALK, [{ text: "Once" }, { kind: "turn.completed", by: "agent", said: 1, text: "Yes", personIn: 1 }]);
      const before = w.rows();
      // The log sends again what Org did not acknowledge, under a newer revision.
      expect(acceptSummary(w.sql, Date.now(), { ...pub, revision: pub.revision + 50, summary: { ...pub.summary, revision: pub.revision + 50 } }).accepted).toBe(true);
      expect(w.rows()).toEqual(before);
      expect(page(feedAll(w.sql, BOT, {})).events.map((e) => e.id)).toHaveLength(2);
    });
  });

  it("says a refused message once, and nothing of an entry the platform sent", async () => {
    await world((w) => {
      const inbox = [
        { id: "tn_refused00001", kind: "turn", by: PERSON, at: new Date().toISOString(), text: "hi", error: "out_of_credits" },
        { id: "tn_refused00002", kind: "turn", by: "platform", at: new Date().toISOString(), text: "hi", error: "out_of_credits" },
      ];
      for (const revision of [100, 101]) acceptSummary(w.sql, Date.now(), { sessionId: TALK, revision, summary: { ...emptySummary({}, null), revision, inbox } as never, occurrences: [] });
      expect(w.rows().map((r) => [r.type, r.key, JSON.parse(r.data)])).toEqual([["message.refused", `${TALK}:inbox:tn_refused00001`, { messageId: "tn_refused00001", reason: "out_of_credits" }]]);
    });
  });

  it("leaves a thread that is neither a bot nor beneath one as it was", async () => {
    await world((w) => {
      w.reports(PLAIN, [{ text: "hello" }, { kind: "message.withdrawn", messageId: "tn_x" }, { kind: "turn.completed", by: "agent", said: 1, text: "hi", personIn: 1 }, { kind: "turn.failed", by: "agent", personIn: 0 }]);
      expect(w.sql.exec("SELECT COUNT(*) AS c FROM bot_event")[0]).toEqual({ c: 0 });
      expect(w.handUpsOwed()).toEqual([]);
      // Its occurrences are the kinds they were: a withdrawal is the feed's alone.
      expect(w.sql.exec<{ kind: string }>("SELECT kind FROM occurrence WHERE session_id = ? ORDER BY n", PLAIN).map((r) => r.kind)).toEqual(["message.received", "turn.completed", "turn.failed"]);
    });
  });

  it("writes a need's opening and its closing, each once, with the need as it then was", async () => {
    await world((w) => {
      const opened = send(w.sql, agent(TALK), "thread.attention", { sid: TALK, what: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }) as { value: { needId: string } };
      const id = opened.value.needId;
      expect(send(w.sql, agent(TALK), "need.withdraw", { needId: id })).not.toHaveProperty("error");
      const created = w.sql.exec<{ created_at: number }>("SELECT created_at FROM need WHERE id = ?", id)[0]!.created_at;
      expect(w.rows().map((r) => [r.type, r.key])).toEqual([
        ["need.opened", `need:${id}:${created}:opened`],
        ["need.closed", `need:${id}:${created}:closed`],
      ]);
      const [open, closed] = page(feedAll(w.sql, BOT, { types: ["need.*"] })).events as [BotEvent, BotEvent];
      expect(open.data.need).toMatchObject({ id, sessionId: TALK, conversation: "support:1", what: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }], state: "open", answer: null });
      expect(closed.data.need).toMatchObject({ id, state: "withdrawn" });
      // A need of an ordinary thread is on no feed.
      send(w.sql, agent(PLAIN), "thread.attention", { sid: PLAIN, what: "And here?" });
      expect(w.rows()).toHaveLength(2);
    });
  });
});

describe("feedOf", () => {
  it("pages forward and back from a cursor, by conversation and by type", async () => {
    await world((w) => {
      for (let i = 0; i < 5; i++) w.says(i % 2 ? TALK2 : TALK, `m${i}`);
      w.replies(TALK, "r");
      const first = page(feedAll(w.sql, BOT, { limit: 2 }));
      expect(first.events.map((e) => e.data.text)).toEqual(["m0", "m1"]);
      expect(first.hasMore).toBe(true);
      const rest = page(feedAll(w.sql, BOT, { after: first.cursor, limit: 500 }));
      expect(rest.events.map((e) => e.data.text)).toEqual(["m2", "m3", "m4", "r"]);
      expect(rest.hasMore).toBe(false);
      // At the end: nothing, and the cursor stays where it is.
      expect(rest.cursor).toBe(feedEnd(w.sql, BOT));
      expect(page(feedAll(w.sql, BOT, { after: rest.cursor }))).toMatchObject({ events: [], cursor: rest.cursor, hasMore: false });
      // Before the end, newest first; and on from there.
      const back = page(feedAll(w.sql, BOT, { before: feedEnd(w.sql, BOT), limit: 4 }));
      expect(back.events.map((e) => e.data.text)).toEqual(["r", "m4", "m3", "m2"]);
      expect(page(feedAll(w.sql, BOT, { before: back.cursor })).events.map((e) => e.data.text)).toEqual(["m1", "m0"]);
      expect(page(feedAll(w.sql, BOT, { conversation: "support:2" })).events.map((e) => e.data.text)).toEqual(["m1", "m3"]);
      expect(page(feedAll(w.sql, BOT, { types: ["message.sent", "turn.*"] })).events.map((e) => e.type)).toEqual(["message.sent"]);
      // A filtered page's cursor is a place in the whole feed: what follows is not read twice.
      const some = page(feedAll(w.sql, BOT, { types: ["message.received"], limit: 2 }));
      expect(page(feedAll(w.sql, BOT, { after: some.cursor })).events.map((e) => e.data.text)).toEqual(["m2", "m3", "m4", "r"]);
      // With no more to read it is the feed's end, also when nothing matched: a sparse filter is not read over again.
      expect(page(feedAll(w.sql, BOT, { types: ["message.received"], limit: 5 }))).toMatchObject({ hasMore: false, cursor: feedEnd(w.sql, BOT) });
      expect(page(feedAll(w.sql, BOT, { types: ["need.*"] }))).toMatchObject({ events: [], hasMore: false, cursor: feedEnd(w.sql, BOT) });
      // `before` holds the cursor's own event: back from the end gives the newest, and `latest` is the end as it is now.
      expect(page(feedAll(w.sql, BOT, { before: feedEnd(w.sql, BOT), limit: 1 })).events.map((e) => e.data.text)).toEqual(["r"]);
      expect(page(feedAll(w.sql, BOT, { before: "latest", limit: 2 })).events.map((e) => e.data.text)).toEqual(["r", "m4"]);
      expect(feedAll(w.sql, BOT, { before: "" })).toMatchObject({ ok: false, code: "reset" });
      expect(feedAll(w.sql, BOT, { after: "latest" })).toMatchObject({ ok: false, code: "reset" });
    });
  });

  it("refuses a request it cannot read, and resets a cursor that is not a place in this feed", async () => {
    await world((w) => {
      w.seed(OTHER, { bot: true });
      w.says(TALK, "one");
      const end = feedEnd(w.sql, BOT);
      expect(feedAll(w.sql, BOT, { after: end, before: end })).toMatchObject({ ok: false, code: "invalid_request" });
      expect(feedAll(w.sql, BOT, { limit: 0 })).toMatchObject({ ok: false, code: "invalid_request" });
      expect(feedAll(w.sql, BOT, { limit: 501 })).toMatchObject({ ok: false, code: "invalid_request" });
      expect(feedAll(w.sql, BOT, { types: ["Message"] })).toMatchObject({ ok: false, code: "invalid_request" });
      // More types than one statement takes: refused, not thrown.
      expect(feedAll(w.sql, BOT, { types: Array.from({ length: FEED_TYPES_MAX }, () => "turn.*") })).toMatchObject({ ok: true });
      expect(feedAll(w.sql, BOT, { types: Array.from({ length: 60 }, () => "turn.*") })).toEqual({ ok: false, code: "invalid_request", field: "types" });
      for (const bad of ["nonsense", feedEnd(w.sql, OTHER), feedCursor(BOT, 1_000_000)]) expect(feedAll(w.sql, BOT, { after: bad })).toEqual({ ok: false, code: "reset", cursor: end });
    });
  });

  it("keeps a cursor a place after the rows it stood on are gone, and never gives what came before it again", async () => {
    await world((w) => {
      w.says(TALK, "kept");
      w.says(TALK2, "goes");
      const end = feedEnd(w.sql, BOT);
      // The newest rows go with their conversation: the end does not move back, and the cursor is still read.
      w.sql.exec("DELETE FROM bot_event WHERE session_id = ?", TALK2);
      expect(feedEnd(w.sql, BOT)).toBe(end);
      w.says(TALK, "after");
      expect(page(feedAll(w.sql, BOT, { after: end })).events.map((e) => e.data.text)).toEqual(["after"]);
    });
  });
});

describe("feedOf: whose rows", () => {
  it("leaves out the rows of a session the reader may not see before the page is cut, in both directions", async () => {
    await world((w) => {
      // A private conversation's rows between public ones.
      w.says(TALK, "a");
      w.says(TALK2, "private 1");
      w.says(TALK, "b");
      w.says(TALK2, "private 2");
      w.says(TALK2, "private 3");
      w.says(TALK, "c");
      const sees: Sees = { sql: "session.id != ?", args: [TALK2] };
      const texts = (r: ReturnType<typeof feedOf>) => page(r).events.map((e) => e.data.text);
      // Forward: a page is full of what the reader may have, and `hasMore` is of those alone.
      const first = page(feedOf(w.sql, BOT, { limit: 2 }, sees));
      expect(first.events.map((e) => e.data.text)).toEqual(["a", "b"]);
      expect(first.hasMore).toBe(true);
      const second = page(feedOf(w.sql, BOT, { after: first.cursor, limit: 2 }, sees));
      expect(second.events.map((e) => e.data.text)).toEqual(["c"]);
      expect(second.hasMore).toBe(false);
      // Backward.
      const back = page(feedOf(w.sql, BOT, { before: "latest", limit: 2 }, sees));
      expect(back.events.map((e) => e.data.text)).toEqual(["c", "b"]);
      expect(back.hasMore).toBe(true);
      expect(page(feedOf(w.sql, BOT, { before: back.cursor, limit: 2 }, sees))).toMatchObject({ events: [{ data: { text: "a" } }], hasMore: false });
      // With every filter at once; and for a reader that sees every session, every row.
      expect(texts(feedOf(w.sql, BOT, { conversation: "support:2" }, sees))).toEqual([]);
      expect(texts(feedOf(w.sql, BOT, { types: ["message.*"], limit: 500 }, sees))).toEqual(["a", "b", "c"]);
      expect(texts(feedAll(w.sql, BOT, {}))).toHaveLength(6);
    });
  });

  it("gives work a conversation started that conversation's key, in its needs and in the conversation's read", async () => {
    await world((w) => {
      // Work a conversation starts is placed beside it, beneath the bot; and work that work started, beneath it.
      const [work, deeper] = [sid(11), sid(12)];
      w.seed(work, { parent: BOT, by: `agent:${TALK}` });
      w.seed(deeper, { parent: work, by: `agent:${work}` });
      w.says(TALK, "Please look into it");
      const { needId } = (send(w.sql, agent(deeper), "thread.attention", { sid: deeper, what: "Which region?" }) as { value: { needId: string } }).value;
      send(w.sql, agent(WORK), "thread.attention", { sid: WORK, what: "Under the conversation" });
      // The self asks nobody by itself; one the platform raises on it is no conversation's.
      expect(send(w.sql, agent(BOT), "thread.attention", { sid: BOT, what: "The self's own" })).toMatchObject({ error: { reason: "bot_no_need" } });
      transact(w.sql, Date.now(), (tx) => platformNeed(tx, { id: "nd_platform0002", session: readSession(w.sql, BOT)!, what: "The platform's", options: null }));
      const needs = page(feedAll(w.sql, BOT, { types: ["need.opened"] })).events.map((e) => [e.sessionId, e.conversation, (e.data.need as { conversation: string | null }).conversation]);
      // The event's `conversation` is where it happened; the need's is whose work it is.
      expect(needs).toEqual([
        [deeper, null, "support:1"],
        [WORK, null, "support:1"],
        [BOT, null, null],
      ]);
      const mine = page(feedAll(w.sql, BOT, { conversation: "support:1" })).events;
      expect(mine.map((e) => e.type)).toEqual(["message.received", "need.opened", "need.opened"]);
      expect((mine[1]!.data.need as { id: string }).id).toBe(needId);
      expect(page(feedAll(w.sql, BOT, { conversation: "support:2" })).events).toEqual([]);
    });
  });

  it("keeps one opening of a platform need said again while it is open", async () => {
    await world((w) => {
      const need = { id: "nd_platform0001", session: readSession(w.sql, TALK)!, what: "Connect the repository", options: null };
      transact(w.sql, 1_000, (tx) => platformNeed(tx, need));
      transact(w.sql, 2_000, (tx) => platformNeed(tx, { ...need, what: "Connect the repository (still)" }));
      expect(w.sql.exec("SELECT created_at, what FROM need WHERE id = ?", need.id)).toEqual([{ created_at: 1_000, what: "Connect the repository (still)" }]);
      expect(w.rows().map((r) => r.key)).toEqual([`need:${need.id}:1000:opened`]);
    });
  });
});

const QUIET = HANDUP_QUIET_MS + 60_000;

describe("the hand-up to the self", () => {
  it("waits for the quiet, tells a conversation's first turn end at once, and moves `told` with what the log took", async () => {
    await world(async (w) => {
      w.says(TALK, "Is the deploy out?");
      // Owed for when the conversation will have been quiet; sent early, it waits on.
      expect(w.handUpsOwed()).toHaveLength(1);
      expect(w.handUpsOwed()[0]!.at).toBeGreaterThan(Date.now() + HANDUP_QUIET_MS - 5_000);
      await w.drain();
      expect(w.held).toEqual([]);
      expect(w.self()).toEqual({ told: null, telling: null });
      expect(w.handUpsOwed()).toHaveLength(1);

      // The first turn end a person was in: now.
      w.replies(TALK, "It is.");
      expect(w.handUpsOwed()[0]!.at).toBeLessThanOrEqual(Date.now());
      await w.drain();
      const [entry] = w.handUps();
      expect(entry).toMatchObject({ kind: "turn", cause: HANDUP_CAUSE, body: { ifBusy: "queue" } });
      expect(entry!.id).toMatch(/^tn_[0-9a-z]{12}$/);
      const text = entry!.body.input!;
      expect(text.startsWith(HANDUP_OPENING)).toBe(true);
      expect(text).toContain(`Conversation support:1 (thread ${TALK})`);
      expect(text).toContain(`${PERSON} wrote:\n> Is the deploy out?`);
      expect(text).toContain("You replied there:\n> It is.");
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
      expect(w.handUpsOwed()).toEqual([]);

      // After that a conversation is told when it has been quiet, not before.
      w.says(TALK, "And the migration?");
      w.replies(TALK, "Tonight.");
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
      w.sql.exec("UPDATE bot_event SET at = at - ?", QUIET);
      await w.drain();
      expect(w.handUps()).toHaveLength(2);
      expect(w.handUps()[1]!.body.input).not.toContain("Is the deploy out?");
      expect(w.handUps()[1]!.body.input).toContain("> And the migration?");
    });
  });

  it("is one message when the log's answer is lost before it took the entry, and when it is lost after", async () => {
    await world(async (w) => {
      w.says(TALK, "First", QUIET);
      w.lose = ["before", "after"];
      // Lost before admission: the log holds nothing, the range is fixed and `told` has not moved.
      await w.drain();
      const range = w.rows().at(-1)!.n;
      expect(w.held).toEqual([]);
      expect(w.self()).toEqual({ told: null, telling: range });
      // What is written meanwhile is not in this range: the retry says what the first try said.
      w.says(TALK, "Second", QUIET);
      // Lost after admission: the log holds the entry, Org does not know it, and `told` has not moved.
      await w.drain();
      expect(w.held).toHaveLength(1);
      expect(w.self()).toEqual({ told: null, telling: range });
      // The retry is the same entry, which the log has: no second message, and `told` moves.
      await w.drain();
      expect(w.tries).toBeGreaterThanOrEqual(3);
      expect(w.held.filter((e) => e.body.input!.includes("> First"))).toHaveLength(1);
      expect(w.held[0]!.body.input).not.toContain("Second");
      expect(w.self().told).toBeGreaterThanOrEqual(range);
      // The rest follows in a hand-up of its own.
      await w.drain();
      expect(w.handUps()).toHaveLength(2);
      expect(new Set(w.handUps().map((e) => e.id)).size).toBe(2);
      expect(w.handUps()[1]!.body.input).toContain("> Second");
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
    });
  });

  it("hands up whole a burst longer than a page, with a withdrawal in it", async () => {
    await world(async (w) => {
      const ids: string[] = [];
      for (let i = 0; i < 210; i++) ids.push(w.says(i % 2 ? TALK2 : TALK, `message ${i}.`, QUIET));
      w.reports(TALK, [{ kind: "message.withdrawn", messageId: ids[100]! }], QUIET);
      for (let i = 210; i < 230; i++) w.says(TALK, `message ${i}.`, QUIET);
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
      const text = w.handUps()[0]!.body.input!;
      expect(text.length).toBeLessThanOrEqual(HANDUP_CHARS + HANDUP_OPENING.length + 7);
      for (const i of [0, 1, 99, 101, 199, 200, 209, 229]) expect(text).toContain(`> message ${i}.`);
      // Taken back inside the range: as if not written.
      expect(text).not.toContain("> message 100.");
      expect(text).not.toContain("took back");
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
      expect(w.rows()).toHaveLength(231);

      // A message told of earlier and taken back since: that is told, by itself, once its conversation is quiet.
      w.reports(TALK, [{ kind: "message.withdrawn", messageId: ids[0]! }]);
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
      w.sql.exec("UPDATE bot_event SET at = at - ?", QUIET);
      await w.drain();
      const second = w.handUps()[1]!.body.input!;
      expect(second).toContain(`Conversation support:1 (thread ${TALK})`);
      expect(second).toContain(`${PERSON} took back an earlier message here, before it was read.`);
      expect(second).not.toContain("message 0.");
    });
  });

  it("does not hold another turn back when the hand-up ahead of it cannot be delivered", async () => {
    await world(async (w) => {
      w.says(TALK, "Not quiet yet");
      transact(w.sql, Date.now(), (tx) => tx.accept(BOT, { id: "tn_other0000001", kind: "turn", body: { input: "Check in", ifBusy: "queue" }, cause: "platform:check-in" }));
      // The try ahead of the turn is lost: the turn goes on, and the hand-up, owed at once beside it, follows.
      w.lose = ["before"];
      await w.drain();
      await w.drain();
      expect(w.held.map((e) => e.cause).sort()).toEqual([HANDUP_CAUSE, "platform:check-in"].sort());
      expect(w.handUps()).toHaveLength(1);
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
    });
  });

  it("carries what fits, one event alone when it is larger, and the rest at once", async () => {
    await world(async (w) => {
      const long = (c: string) => c.repeat(HANDUP_CHARS - 1_000);
      w.says(TALK, long("a"), QUIET);
      // What the budget leaves is not waited for, though its conversation is not quiet.
      w.says(TALK2, long("b"));
      w.says(TALK2, "c".repeat(HANDUP_CHARS * 2));
      await w.drain();
      await w.drain();
      expect(w.handUps().map((e) => e.body.input!.match(/wrote:\n> (.)/)![1])).toEqual(["a", "b", "c"]);
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
    });
  });

  it("goes ahead of another turn Org sends the self", async () => {
    await world(async (w) => {
      w.says(TALK, "Not quiet yet");
      // Another turn for the self, from Org: a `tell`, a schedule's run, a check-in.
      transact(w.sql, Date.now(), (tx) => tx.accept(BOT, { id: "tn_other0000001", kind: "turn", body: { input: "Check in", ifBusy: "queue" }, cause: "platform:check-in" }));
      expect(w.self().telling).toBe(w.rows().at(-1)!.n);
      await w.drain();
      expect(w.held.map((e) => e.cause)).toEqual([HANDUP_CAUSE, "platform:check-in"]);
      expect(w.held[0]!.body.input).toContain("> Not quiet yet");
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
      // A turn to a conversation, and one to the self with nothing waiting, put nothing ahead.
      transact(w.sql, Date.now(), (tx) => {
        tx.accept(TALK, { id: "tn_other0000002", kind: "turn", body: { input: "x" }, cause: "platform:check-in" });
        tx.accept(BOT, { id: "tn_other0000003", kind: "turn", body: { input: "y" }, cause: "platform:check-in" });
      });
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
    });
  });

  it("goes ahead of the report of work beneath the self", async () => {
    await world(async (w) => {
      const work = sid(9);
      w.seed(work, { parent: BOT });
      w.says(TALK, "Not quiet yet");
      w.reports(work, [{ kind: "turn.completed", by: "agent", said: 1, text: "Finished.", personIn: 0, cause: "platform:start" }]);
      await w.drain();
      await w.drain();
      expect(w.held.map((e) => e.cause)).toEqual([HANDUP_CAUSE, `report:${work}`]);
    });
  });

  it("moves `told` only when the self's runner has taken the turn, and asks again when the self's log says so", async () => {
    await world(async (w) => {
      w.runner = "waits";
      w.says(TALK, "First", QUIET);
      await w.drain();
      const range = w.rows().at(-1)!.n;
      // The log holds the entry, the runner has not taken it: the range stays, and nothing is owed that would spin.
      expect(w.handUps()).toMatchObject([{ state: "waiting" }]);
      expect(w.self()).toEqual({ told: null, telling: range });
      expect(w.handUpsOwed()).toEqual([]);
      // More is written meanwhile: one hand-up outstanding, not two.
      w.says(TALK2, "Second", QUIET);
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
      // The self's log says it again while the entry still waits: nothing to ask.
      w.selfSummary();
      expect(w.handUpsOwed().filter((o) => o.at <= Date.now())).toEqual([]);
      // The runner takes it; the log's next summary no longer holds it: asked, answered `delivered`, `told` moves.
      w.runs();
      w.runner = "takes";
      w.selfSummary();
      await w.drain();
      expect(w.self().told).toBeGreaterThanOrEqual(range);
      await w.drain();
      expect(w.handUps().map((e) => e.body.input!.includes("> Second"))).toEqual([false, true]);
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
    });
  });

  it("tries again later, under the same id, a hand-up the runner's full queue refused", async () => {
    await world(async (w) => {
      w.runner = "queue_full";
      w.says(TALK, "First", QUIET);
      await w.drain();
      const range = w.rows().at(-1)!.n;
      // Refused and put away, the range kept, and the next try a while off.
      expect(w.held).toEqual([]);
      expect(w.self()).toEqual({ told: null, telling: range });
      const [slot] = w.handUpsOwed();
      expect(slot!.at).toBeGreaterThan(Date.now() + HANDUP_RETRY_MS - 5_000);
      // The self's summary (its turns going on) does not bring it sooner.
      w.selfSummary();
      expect(w.handUpsOwed()).toEqual([slot]);
      // The queue has room: the same entry, once.
      w.runner = "takes";
      await w.drain();
      expect(w.handUps()).toMatchObject([{ state: "delivered" }]);
      expect(w.handUps()[0]!.body.input).toContain("> First");
      expect(w.self()).toEqual({ told: range, telling: null });
    });
  });

  it("sends one dismiss when two calls read the same refusal, and a new one for the next refusal", async () => {
    await world(async (w) => {
      w.runner = "queue_full";
      w.says(TALK, "First", QUIET);
      const handUp = () => (w.org as unknown as { handUp(bot: string, now: boolean): Promise<void> }).handUp(BOT, true);
      // Two calls for one range, each past its `accept` before the other dismisses.
      await Promise.all([handUp(), handUp()]);
      expect(w.dismisses).toMatchObject([{ named: true }]);
      expect(w.held).toEqual([]);
      // Refused again a minute on: that refusal's dismiss is another, so the entry is put away again.
      await w.drain();
      expect(w.dismisses).toMatchObject([{ named: true }, { named: true }]);
      expect(w.held).toEqual([]);
      w.runner = "takes";
      await w.drain();
      expect(w.handUps()).toMatchObject([{ state: "delivered" }]);
      expect(w.dismisses.filter((e) => !e.named)).toEqual([]);
    });
  });

  it("leaves what a call that overlapped owes when its own dismiss returns late", async () => {
    await world(async (w) => {
      w.says(TALK2, "Earlier", QUIET);
      w.says(TALK, "a".repeat(HANDUP_CHARS - 1_000), QUIET);
      w.says(TALK2, "b".repeat(HANDUP_CHARS - 1_000));
      // One call read the range as refused and waits on its dismiss; meanwhile another sent the range, the runner
      // took it, and the rest of what the budget cut is owed at once.
      const range = transact(w.sql, Date.now(), (tx) => beginHandUp(tx, BOT, true))!;
      transact(w.sql, Date.now(), (tx) => settleHandUp(tx, BOT, range));
      const [rest] = w.handUpsOwed();
      expect(JSON.parse(rest!.body)).toMatchObject({ now: true });
      transact(w.sql, Date.now(), (tx) => retryHandUp(tx, BOT, range));
      expect(w.handUpsOwed()).toEqual([rest]);
      await w.drain();
      expect(w.handUps().at(-1)!.body.input).toContain("bbbb");
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
    });
  });

  it("puts each refusal away under a dismiss of its own when the log names no admission", async () => {
    await world(async (w) => {
      w.runner = "queue_full";
      w.old = true;
      w.says(TALK, "First", QUIET);
      for (const round of [1, 2, 3]) {
        await w.drain();
        expect(w.held).toEqual([]);
        expect(w.dismisses).toHaveLength(round);
        expect(w.dismisses.every((e) => e.named && e.body.entryId !== undefined && !("admission" in e.body))).toBe(true);
        expect(new Set(w.dismisses.map((e) => e.id)).size).toBe(round);
      }
    });
  });

  it("puts a second refusal away with its first dismiss, when each refusal comes after the log's answer and is read by a plain call", async () => {
    await world(async (w) => {
      w.runner = "queue_full";
      w.late = true;
      w.says(TALK, "First", QUIET);
      const range = w.rows().at(-1)!.n;
      // Each round as the real log has it: taken and waiting; refused by the runner after; read by the call the
      // self's summary owes, which dismisses it and owes the retry; the retry takes it anew.
      for (const round of [1, 2, 3]) {
        await w.drain();
        expect(w.handUps()).toMatchObject([{ state: "waiting", n: round }]);
        w.answers();
        w.selfSummary();
        await w.drain();
        expect(w.held).toEqual([]);
        expect(w.dismisses).toHaveLength(round);
        expect(w.dismisses.every((e) => e.named)).toBe(true);
        expect(new Set(w.dismisses.map((e) => e.id)).size).toBe(round);
        expect(w.self()).toEqual({ told: null, telling: range });
      }
      w.runner = "takes";
      await w.drain();
      w.answers();
      w.selfSummary();
      await w.drain();
      expect(w.self()).toEqual({ told: range, telling: null });
      expect(w.dismisses).toHaveLength(3);
    });
  });

  it("does not count as sent a refused hand-up whose text changed before the next try", async () => {
    await world(async (w) => {
      w.runner = "queue_full";
      w.says(TALK, "First", QUIET);
      w.says(TALK, "Second", QUIET);
      const range = w.rows().at(-1)!.n;
      // The log took the range's entry and the runner refused it; Org has not read that yet.
      w.held.push({ id: handUpId(BOT, 0, range), kind: "turn", body: { input: "the text as an earlier build worded it" }, cause: HANDUP_CAUSE, state: "refused", error: { code: "queue_full", message: "" } });
      await w.drain();
      // Not a conflict: the refusal is read, the entry put away, and nothing counted as told.
      expect(w.held).toEqual([]);
      expect(w.self()).toEqual({ told: null, telling: range });
      w.runner = "takes";
      await w.drain();
      expect(w.handUps()).toMatchObject([{ state: "delivered" }]);
      expect(w.handUps()[0]!.body.input).toContain("> Second");
      expect(w.self()).toEqual({ told: range, telling: null });
    });
  });

  it("keeps the rest of a cut range owed at once when a try ahead of another turn finds nothing quiet", async () => {
    await world(async (w) => {
      // A conversation's first turn end is told at once, so the second one's is not its first here.
      w.says(TALK2, "Earlier", QUIET);
      w.says(TALK, "a".repeat(HANDUP_CHARS - 1_000), QUIET);
      w.says(TALK2, "b".repeat(HANDUP_CHARS - 1_000));
      // The first part goes; the rest, in a conversation not quiet, is owed at once.
      const first = transact(w.sql, Date.now(), (tx) => beginHandUp(tx, BOT, true))!;
      transact(w.sql, Date.now(), (tx) => settleHandUp(tx, BOT, first));
      const [rest] = w.handUpsOwed();
      expect(JSON.parse(rest!.body)).toMatchObject({ now: true });
      // A try ahead of another turn, come late: it waits for quiet itself, and leaves that call as it is.
      expect(transact(w.sql, Date.now(), (tx) => beginHandUp(tx, BOT, false))).toBeNull();
      expect(w.handUpsOwed()).toEqual([rest]);
    });
  });

  it("moves on from a hand-up the runner refused for good, and from one whose id the log holds with other text", async () => {
    await world(async (w) => {
      w.runner = "invalid_request";
      w.says(TALK, "First", QUIET);
      await w.drain();
      // Shown on the self as a turn that did not run; the feed keeps the words, and the next hand-up is not behind it.
      expect(w.handUps()).toMatchObject([{ state: "refused" }]);
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
      expect(w.handUpsOwed()).toEqual([]);

      w.runner = "takes";
      w.says(TALK, "Second", QUIET);
      // The log already holds this range's id with other text, as something that is not a hand-up.
      const next = w.rows().at(-1)!.n;
      w.held.push({ id: handUpId(BOT, w.self().told ?? 0, next), kind: "turn", body: { input: "as it was first sent" }, cause: "platform:system", state: "delivered" });
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
      expect(w.self()).toEqual({ told: next, telling: null });
    });
  });

  it("ends the try when the self's log is gone or closed to it, without holding the bot's other calls", async () => {
    for (const gone of ["not_found", "forbidden"] as const) {
      await world(async (w) => {
        w.gone = gone;
        w.says(TALK, "First", QUIET);
        await w.drain();
        // Not thrown: nothing retries ahead of a stop, a destroy or a change of access in the bot's group.
        expect(w.handUpsOwed()).toEqual([]);
        const range = w.rows().at(-1)!.n;
        expect(w.self()).toEqual({ told: null, telling: range });
        // The hourly pass asks again; when the log is back, the same range goes.
        w.gone = null;
        await w.org.alarm();
        await w.drain();
        expect(w.handUps()).toHaveLength(1);
        expect(w.self()).toEqual({ told: range, telling: null });
      });
    }
    // A full inbox passes: that one is retried by the call.
    await world(async (w) => {
      w.gone = "inbox_full";
      w.says(TALK, "First", QUIET);
      await w.drain();
      expect(w.handUpsOwed()).toHaveLength(1);
      w.gone = null;
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
    });
  });

  it("tells a withdrawal with its own message, whichever conversation the message went on to", async () => {
    await world(async (w) => {
      // One message id in two conversations (a message steered on keeps its id): the pair is session and message.
      w.says(TALK, "Kept in one", QUIET, "tn_shared000001");
      w.says(TALK2, "Taken back in two", QUIET, "tn_shared000001");
      w.reports(TALK2, [{ kind: "message.withdrawn", messageId: "tn_shared000001" }], QUIET);
      // And a third: taken back and written again there.
      w.says(TALK2, "Written again", QUIET, "tn_shared000002");
      await w.drain();
      const text = w.handUps()[0]!.body.input!;
      expect(text).toContain("> Kept in one");
      expect(text).toContain("> Written again");
      expect(text).not.toContain("Taken back in two");
      expect(text).not.toContain("took back");
    });
  });

  it("never shows a message taken back before its range was fixed, however far apart the two rows are", async () => {
    await world(async (w) => {
      const m = w.says(TALK, "SECRET-WORDS", QUIET);
      // More than one hand-up's worth between the message and its withdrawal.
      for (let i = 0; i < 6; i++) w.says(TALK2, `${i}`.repeat(HANDUP_CHARS / 4), QUIET);
      w.reports(TALK, [{ kind: "message.withdrawn", messageId: m }], QUIET);
      for (let i = 0; i < 4; i++) await w.drain();
      expect(w.handUps().length).toBeGreaterThan(1);
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
      for (const e of w.handUps()) {
        expect(e.body.input).not.toContain("SECRET-WORDS");
        expect(e.body.input).not.toContain("took back");
      }
    });
  });

  it("says that a message was taken back, without its words, when its range was already fixed", async () => {
    await world(async (w) => {
      w.runner = "waits";
      const m = w.says(TALK, "Already on its way", QUIET);
      await w.drain();
      expect(w.self().telling).toBe(w.rows().at(-1)!.n);
      // Taken back while the hand-up that holds it is outstanding: that text is not unmade, and the self is told.
      w.reports(TALK, [{ kind: "message.withdrawn", messageId: m }], QUIET);
      expect(JSON.parse(w.rows().at(-1)!.data)).not.toHaveProperty("untold");
      w.runs();
      w.runner = "takes";
      w.selfSummary();
      await w.drain();
      await w.drain();
      expect(w.handUps()).toHaveLength(2);
      expect(w.handUps()[0]!.body.input).toContain("> Already on its way");
      expect(w.handUps()[1]!.body.input).toContain("took back an earlier message here, before it was read.");
      expect(w.handUps()[1]!.body.input).not.toContain("Already on its way");
    });
  });

  it("cuts one event larger than a hand-up, says so, and stays under what the runner takes", async () => {
    await world(async (w) => {
      // Many short lines: quoting adds to each, which is why the budget is of the text as sent.
      const big = Array.from({ length: 50_000 }, () => "x").join("\n");
      expect(big.length).toBeGreaterThan(99_000);
      w.says(TALK, big, QUIET);
      w.says(TALK, "after it", QUIET);
      await w.drain();
      await w.drain();
      const [first, second] = w.handUps();
      expect(first!.body.input!.length).toBeLessThan(HANDUP_CHARS + 1_000);
      expect(first!.body.input).toContain(`(Cut here: the first ${HANDUP_CHARS.toLocaleString("en-US")} of`);
      expect(first!.body.input).toContain("The whole is in that conversation's thread.)");
      expect(second!.body.input).toContain("> after it");
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
      // The feed keeps the whole.
      expect((page(feedAll(w.sql, BOT, { limit: 1 })).events[0]!.data.text as string).length).toBe(big.length);
    });
  });

  it("owes nothing for rows the self is not told of by themselves, at a write and at the hourly pass", async () => {
    await world(async (w) => {
      // A turn of work beneath the bot failed: on the feed, and no reason to wake the self.
      w.reports(WORK, [{ kind: "turn.failed", by: "agent", error: "boom" }], QUIET);
      expect(w.types()).toEqual(["turn.failed"]);
      expect(w.handUpsOwed()).toEqual([]);
      await w.org.alarm();
      expect(w.handUpsOwed()).toEqual([]);
      expect(w.self()).toEqual({ told: null, telling: null });
      // It goes with the next thing that is.
      w.says(TALK, "Hello", QUIET);
      await w.drain();
      expect(w.handUps()).toHaveLength(1);
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });
    });
  });

  it("tells a conversation's first turn end at once also when it ends while another range is outstanding", async () => {
    await world(async (w) => {
      w.runner = "waits";
      w.says(TALK, "First", QUIET);
      await w.drain();
      // A second conversation begins and its first turn ends while the first hand-up waits.
      w.says(TALK2, "Hi");
      w.replies(TALK2, "Hello.");
      w.runs();
      w.runner = "takes";
      w.selfSummary();
      await w.drain();
      // Settling the first range owes the next at once, not after the quiet: it is sent, or due now.
      await w.org.drain();
      expect(w.handUpsOwed().filter((o) => o.at > Date.now())).toEqual([]);
      expect(w.handUps()).toHaveLength(2);
      expect(w.handUps()[1]!.body.input).toContain("You replied there:\n> Hello.");
    });
  });

  it("says nothing of a range that holds nothing to say, and is owed again by the hourly pass when its call is gone", async () => {
    await world(async (w) => {
      // A message written and taken back before anyone was told.
      const m = w.says(TALK, "Oops", QUIET);
      w.reports(TALK, [{ kind: "message.withdrawn", messageId: m }], QUIET);
      await w.drain();
      expect(w.held).toEqual([]);
      expect(w.self()).toEqual({ told: w.rows().at(-1)!.n, telling: null });

      w.says(TALK, "Still there?", QUIET);
      w.sql.exec("DELETE FROM _owed WHERE call = 'Bot.handUp'");
      await w.org.alarm();
      await w.drain();
      await w.drain();
      expect(w.handUps().map((e) => e.body.input!.includes("> Still there?"))).toEqual([true]);
    });
  });
});
