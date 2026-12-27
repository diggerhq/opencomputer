import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { accessOf } from "../src/actors/org/access.js";
import { becomeBot, ConversationIdTaken, conversationId, conversationOf, convertBots, personKey } from "../src/actors/org/conversations.js";
import { authored } from "../src/actors/org/mutations/doc.js";
import { removeSession } from "../src/actors/org/mutations/remove-session.js";
import { runMutation } from "../src/actors/org/mutations/run.js";
import { botOf, isConversation, readSession } from "../src/actors/org/records.js";
import { STEPS, addBotFromSeq, addConversations } from "../src/actors/org/schema.js";
import { summaryOf } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { earlierFrom } from "../src/actors/org/work.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { platformPrincipal } from "../src/auth/principal.js";
import { member, withActor } from "./org.test.js";

/**
 * A bot's conversations in Org (design 028, slice A1): one per bot and key whoever asks first, what a conversation
 * refuses, what reaches every conversation of a bot, and what a thread that becomes a bot keeps. Org's part of a
 * contract the runner, the API and the app are built against.
 */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
const [BOT, PLAIN, UNDER, DEEP] = ["cs_0000000000000b01", "cs_0000000000000b02", "cs_0000000000000b03", "cs_0000000000000b04"] as const;
const agentOf = (p: Principal, id: string): Principal => ({ ...p, subject: id, kind: "agent", via: "agent", audiences: [], session: id });
const row = (sql: Sql, id: string) => readSession(sql, id)!;

describe("a bot's conversations", () => {
  it("makes one conversation for a bot and a key, whoever asks first, and an owner's when a thread becomes a bot", async () => {
    await withActor("conv-one", async (org, fakes, sql) => {
      const a = member("usr_a", "conv-one");
      await org.createSession(a, { id: BOT });
      expect(await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" })).not.toHaveProperty("error");
      const own = conversationId(BOT, personKey("usr_a"));
      expect(row(sql, own)).toMatchObject({ parent_session: BOT, conversation_key: "user:usr_a", owner: "usr_a", bot: 0 });
      expect(isConversation(sql, row(sql, own))).toBe(true);
      // A bot from its start has no earlier talk, and its place in the feed is the store's count: nothing from before is handed up.
      expect(row(sql, BOT).told).toBe(0);
      expect(row(sql, BOT).bot_from_seq).toBeNull();

      const first = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "user:usr_b", { firstInput: "Hello", as: member("usr_b", "conv-one") }));
      const second = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "user:usr_b", { firstInput: "Again", as: member("usr_b", "conv-one") }));
      expect([first.made, second.made, first.s.id === second.s.id]).toEqual([true, false, true]);
      expect(sql.exec("SELECT id FROM session WHERE conversation_key = 'user:usr_b'")).toHaveLength(1);
      // A second bot's conversation with the same person is another thread.
      expect(conversationId(PLAIN, "user:usr_b")).not.toBe(first.s.id);
      await org.drain();
      // The later message goes on in the same thread, as a turn there.
      const turns = fakes.calls.filter((c) => c[0] === "SessionLog.accept").map((c) => (c[1] as { kind: string; body: { input?: string } }).body.input);
      expect(turns).toContain("Again");
    });
  });

  it("refuses is_conversation where a conversation is not a thread of its own, and slack_thread for a thread in Slack", async () => {
    await withActor("conv-refuse", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-refuse");
      for (const id of [BOT, PLAIN]) await org.createSession(a, { id });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const c = conversationId(BOT, personKey("usr_a"));
      const no = { error: { code: "refused", reason: "is_conversation" } };
      expect(await org.mutate(a, { name: "thread.done", args: { sid: c }, idem: "r1" })).toMatchObject(no);
      expect(await org.mutate(a, { name: "thread.bot", args: { sid: c, bot: true }, idem: "r2" })).toMatchObject(no);
      expect(await org.mutate(a, { name: "thread.delete", args: { sid: c, threads: "delete" }, idem: "r3" })).toMatchObject(no);
      expect(await org.mutate(a, { name: "thread.place", args: { sid: c, parent: null }, idem: "r4" })).toMatchObject(no);
      expect(await org.mutate(a, { name: "thread.place", args: { sid: PLAIN, parent: c }, idem: "r5" })).toMatchObject(no);
      expect(await org.mutate(agentOf(a, c), { name: "page.set", args: { sid: c, summary: "Mine" }, idem: "r6" })).toMatchObject(no);
      expect(await org.patchSession(a, c, { settings: { id: "ie_1", body: { model: "m" } } })).toMatchObject({ ok: false, code: "refused", reason: "is_conversation" });
      expect(await org.createSession(a, { id: UNDER, parent: c })).toMatchObject({ ok: false, code: "refused", reason: "is_conversation" });
      // What a conversation's own agent starts goes under its bot.
      expect(await org.createSession(agentOf(a, c), { id: UNDER, input: "Look" })).toMatchObject({ ok: true, session: { parentSession: BOT } });

      sql.exec("UPDATE session SET slack_thread_key = 'T1:C1:1.1' WHERE id = ?", PLAIN);
      expect(await org.mutate(a, { name: "thread.bot", args: { sid: PLAIN, bot: true }, idem: "s1" })).toMatchObject({ error: { code: "refused", reason: "slack_thread" } });
      // One that is a bot from before is a thread again at the hourly pass, and gets no conversation.
      sql.exec("UPDATE session SET bot = 1 WHERE id = ?", PLAIN);
      transact(sql, Date.now(), (tx) => convertBots(tx, (s) => void runMutation(tx, platformPrincipal("conv-refuse"), "thread.bot", { sid: s.id, bot: false })));
      expect(row(sql, PLAIN).bot).toBe(0);
      expect(readSession(sql, conversationId(PLAIN, personKey("usr_a")))).toBeNull();
    });
  });

  it("carries access and settings to every conversation, and ends and restores them with the bot", async () => {
    await withActor("conv-reach", async (org, fakes, sql) => {
      const a = member("usr_a", "conv-reach");
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const mine = conversationId(BOT, personKey("usr_a"));
      const theirs = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "user:usr_b")).s.id;
      // A conversation made later starts with the bot's access; a change to it reaches all, asked of the bot or of one.
      expect(await org.patchSession(a, BOT, { access: { mode: "owner" } })).toMatchObject({ ok: true });
      expect([BOT, mine, theirs].map((id) => row(sql, id).audience)).toEqual(Array(3).fill("member:usr_a"));
      expect(await org.patchSession(a, mine, { access: { mode: "org" } })).toMatchObject({ ok: true });
      expect([BOT, mine, theirs].map((id) => row(sql, id).audience)).toEqual(Array(3).fill("org"));
      // The self's access says it is one; a conversation's does not.
      expect([accessOf(sql, BOT)?.bot, accessOf(sql, mine)?.bot]).toEqual([true, undefined]);

      fakes.calls.length = 0;
      expect(await org.patchSession(a, BOT, { settings: { id: "ie_set", body: { model: "m2" } } })).toMatchObject({ ok: true });
      await org.drain();
      const settings = fakes.calls.filter((c) => c[0] === "SessionLog.accept" && (c[1] as { kind: string }).kind === "settings");
      expect(settings).toHaveLength(3);
      expect(new Set(settings.map((c) => (c[1] as { id: string }).id)).size).toBe(3);

      const done = await org.mutate(a, { name: "thread.done", args: { sid: BOT }, idem: "d1" });
      expect(done).not.toHaveProperty("error");
      expect([mine, theirs].every((id) => row(sql, id).done_at !== null)).toBe(true);
      expect(await org.mutate(a, { name: "undo", args: { opId: (done as { opId: string }).opId }, idem: "u1" })).not.toHaveProperty("error");
      expect([BOT, mine, theirs].every((id) => row(sql, id).done_at === null)).toBe(true);
    });
  });

  it("keeps a thread's id, what is beneath it and where its talk ended when it becomes a bot, and its conversations across an un-make", async () => {
    await withActor("conv-become", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-become");
      await org.createSession(a, { id: BOT });
      await org.createSession(agentOf(a, BOT), { id: UNDER, input: "Look" });
      sql.exec("UPDATE session SET summary = json_set(summary, '$.lastSeq', 41) WHERE id = ?", BOT);
      // Another bot's feed has rows: this one starts after them, though it has none of its own.
      for (const k of ["o1", "o2"]) sql.exec("INSERT INTO bot_event (bot, key, type, session_id, data, at) VALUES ('cs_other', ?, 'message.received', 'cs_other', '{}', 1)", k);
      expect(summaryOf(row(sql, BOT)).lastSeq).toBe(41);
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const mine = conversationId(BOT, personKey("usr_a"));
      // The same thread under the same id, so a link written before still reads it; the work it started stays beneath it.
      expect(await org.getSession(a, BOT)).toMatchObject({ ok: true, session: { id: BOT, bot: true, botFromSeq: 41, conversation: null } });
      expect(await org.getSession(a, UNDER)).toMatchObject({ ok: true, session: { parentSession: BOT, conversation: null } });
      expect(await org.getSession(a, mine)).toMatchObject({ ok: true, session: { parentSession: BOT, conversation: "user:usr_a" } });
      // The owner's conversation, which has said nothing, begins from the talk before that place.
      expect(earlierFrom(sql, mine)).toEqual({ bot: BOT, seq: 41 });

      // Un-made, its conversation is an ordinary thread that keeps its key; made again, it is its conversation again.
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: false }, idem: "b2" });
      expect([isConversation(sql, row(sql, mine)), row(sql, mine).conversation_key]).toEqual([false, "user:usr_a"]);
      sql.exec("UPDATE session SET summary = json_set(summary, '$.lastSeq', 77) WHERE id = ?", BOT);
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b3" });
      expect(isConversation(sql, row(sql, mine))).toBe(true);
      // Written once, both.
      expect([row(sql, BOT).bot_from_seq, row(sql, BOT).told]).toEqual([41, 2]);
      transact(sql, Date.now(), (tx) => becomeBot(tx, row(sql, BOT)));
      expect(sql.exec("SELECT id FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL", BOT)).toHaveLength(1);
    });
  });

  it("does not adopt a thread a client made under a conversation's id, and takes back one moved while its bot was un-made, shared as the bot is", async () => {
    await withActor("conv-find", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-find");
      for (const id of [BOT, PLAIN]) await org.createSession(a, { id });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const squatted = conversationId(BOT, "user:usr_b");
      await org.createSession(member("usr_b", "conv-find"), { id: squatted });
      expect(() => transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "user:usr_b", { firstInput: "Hello" }))).toThrow(ConversationIdTaken);
      expect(row(sql, squatted)).toMatchObject({ owner: "usr_b", parent_session: null, conversation_key: null });

      const mine = conversationId(BOT, personKey("usr_a"));
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: false }, idem: "b2" });
      expect(await org.mutate(a, { name: "thread.place", args: { sid: mine, parent: PLAIN }, idem: "p1" })).not.toHaveProperty("error");
      expect(await org.patchSession(a, mine, { access: { mode: "owner" } })).toMatchObject({ ok: true });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b3" });
      expect(row(sql, mine)).toMatchObject({ parent_session: BOT, audience: row(sql, BOT).audience, writers: row(sql, BOT).writers });
    });
  });

  it("gives the self a person's answer to a need it raised before it was a bot, as a turn it takes", async () => {
    await withActor("conv-need", async (org, fakes, sql) => {
      const a = member("usr_a", "conv-need");
      await org.createSession(a, { id: BOT });
      sql.exec("UPDATE session SET owner_name = 'Ada' WHERE id = ?", BOT);
      const raised = await org.mutate(agentOf(a, BOT), { name: "thread.attention", args: { sid: BOT, what: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }, idem: "n1" });
      expect(raised).not.toHaveProperty("error");
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const need = sql.exec<{ id: string }>("SELECT id FROM need WHERE session_id = ? AND state = 'open'", BOT)[0]!;
      fakes.calls.length = 0;
      expect(await org.mutate(a, { name: "need.answer", args: { needId: need.id, option: 0, text: "On Friday" }, idem: "n2" })).not.toHaveProperty("error");
      await org.drain();
      const turn = fakes.calls.find((c) => c[0] === "SessionLog.accept" && (c[1] as { cause?: string }).cause?.startsWith("answer")) as [string, { body: { input: string } }, Principal];
      // The platform's turn, which the self's log takes, saying whose answer it is.
      expect(turn[2].kind).toBe("platform");
      expect(turn[1].body.input).toBe('Ada answered the need "Ship it?":\n\nYes\n\nOn Friday');
    });
  });

  it("starts a conversation from its bot's row, with who it is with and none of the other conversations", async () => {
    await withActor("conv-start", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-start");
      await org.createSession(a, { id: BOT });
      sql.exec("UPDATE session SET owner_name = 'Ada' WHERE id = ?", BOT);
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      await org.createSession(agentOf(a, BOT), { id: UNDER, input: "Look" });
      sql.exec("UPDATE session SET page_summary = 'Minds the inbox' WHERE id = ?", BOT);
      const mine = conversationId(BOT, personKey("usr_a"));
      const other = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "client-key")).s.id;
      const start = await org.start(agentOf(a, mine), mine);
      expect(start).toMatchObject({ bot: false, conversation: { key: "user:usr_a", bot: BOT, told: true, who: "Ada" }, summary: "Minds the inbox", doc: { rev: 0 } });
      const ids = (start as { threads: { id: string }[] }).threads.map((t) => t.id);
      expect([ids.includes(BOT), ids.includes(UNDER), ids.includes(other)]).toEqual([true, true, false]);
      expect(await org.start(agentOf(a, other), other)).toMatchObject({ conversation: { key: "client-key", who: null } });
      // The self sees its conversations, each marked as one.
      const self = (await org.start(agentOf(a, BOT), BOT)) as { threads: { id: string; conversation?: { key: string } }[] };
      expect(self.threads.find((t) => t.id === other)?.conversation).toMatchObject({ key: "client-key", spokeAt: null, waits: false });
      expect(self.threads.find((t) => t.id === UNDER)?.conversation).toBeUndefined();
      // Something of it not yet handed up: not told.
      sql.exec("INSERT INTO bot_event (bot, key, type, session_id, data, at) VALUES (?, 'k1', 'message.received', ?, '{}', 1)", BOT, mine);
      expect(await org.start(agentOf(a, mine), mine)).toMatchObject({ conversation: { told: false } });
    });
  });

  it("derives the bot above a thread and what a conversation is, as the SDK does", async () => {
    await withActor("conv-derive", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-derive");
      for (const id of [BOT, PLAIN]) await org.createSession(a, { id });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      await org.createSession(agentOf(a, BOT), { id: UNDER, input: "Look" });
      await org.createSession(agentOf(a, UNDER), { id: DEEP, input: "Closer" });
      const c = conversationId(BOT, personKey("usr_a"));
      const of = (id: string) => [botOf(sql, row(sql, id))?.id ?? null, isConversation(sql, row(sql, id))];
      expect([of(c), of(UNDER), of(DEEP), of(PLAIN), of(BOT)]).toEqual([[BOT, true], [BOT, false], [BOT, false], [null, false], [BOT, false]]);
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: false }, idem: "b2" });
      expect([of(c), of(UNDER), of(BOT)]).toEqual([[null, false], [null, false], [null, false]]);
    });
  });

  it("deletes a session's feed rows with it, and a bot's whole feed", async () => {
    await withActor("conv-delete", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-delete");
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      await org.createSession(agentOf(a, BOT), { id: UNDER, input: "Look" });
      const c = conversationId(BOT, personKey("usr_a"));
      const put = (key: string, session: string) => sql.exec("INSERT INTO bot_event (bot, key, type, session_id, data, at) VALUES (?, ?, 'message.received', ?, '{}', 1)", BOT, key, session);
      put("k1", UNDER);
      put("k2", c);
      transact(sql, Date.now(), (tx) => removeSession(tx, row(sql, UNDER)));
      expect(sql.exec("SELECT key FROM bot_event")).toEqual([{ key: "k2" }]);
      expect(await org.mutate(a, { name: "thread.delete", args: { sid: BOT, threads: "delete" }, idem: "x1" })).not.toHaveProperty("error");
      expect(sql.exec("SELECT key FROM bot_event")).toEqual([]);
      expect(readSession(sql, c)).toBeNull();
    });
  });

  it("adds its columns to a store that holds sessions, each null", async () => {
    const at = STEPS.indexOf(addConversations);
    expect(at).toBeGreaterThan(0);
    await runInDurableObject(ORGS.getByName(`conv-migrate-${Math.random()}`), async (_instance, state) => {
      const sql = sqlOf(state.storage);
      // The store may have been opened already: then the columns are there, and the step is shown to leave them be.
      migrate(sql, STEPS.slice(0, at));
      const had = sql.exec<{ name: string }>("PRAGMA table_info(session)").some((c) => c.name === "conversation_key");
      if (!had) {
        sql.exec(
          "INSERT INTO session (id, owner, origin, machine, created_at, created_by, summary, version, audience) VALUES ('cs_old', 'usr_a', '{}', 'm', 1, 'user:usr_a', '{}', 1, 'org')",
        );
      }
      addConversations(sql);
      addBotFromSeq(sql);
      if (!had) expect(sql.exec("SELECT conversation_key, told, telling, bot_from_seq FROM session WHERE id = 'cs_old'")).toEqual([{ conversation_key: null, told: null, telling: null, bot_from_seq: null }]);
      await state.storage.deleteAlarm();
    });
  });
});

describe("whose line is whose", () => {
  it("gives a save's changed lines to who saved, and leaves the others their author", () => {
    const old = "one\ntwo\nthree";
    const spans = [
      { from: 0, to: 2, by: "agent:cs_b" },
      { from: 2, to: 3, by: "user:usr_a" },
    ];
    const by = (text: string) => {
      const out = authored(old, spans, text, "user:usr_c")!;
      return text.split("\n").map((_, i) => out.find((s) => s.from <= i && i < s.to)?.by ?? null);
    };
    expect(by("one\nTWO\nthree")).toEqual(["agent:cs_b", "user:usr_c", "user:usr_a"]);
    expect(by("zero\none\ntwo\nthree\nfour")).toEqual(["user:usr_c", "agent:cs_b", "agent:cs_b", "user:usr_a", "user:usr_c"]);
    expect(by("three")).toEqual(["user:usr_a"]);
  });
});
