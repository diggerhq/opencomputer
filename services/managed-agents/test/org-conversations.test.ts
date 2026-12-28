import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { accessOf } from "../src/actors/org/access.js";
import { becomeBot, conversationFree, ConversationIdTaken, conversationId, conversationOf, convertBots, isClientKey, personKey } from "../src/actors/org/conversations.js";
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
import answer from "./fixtures/conversation-start.json" with { type: "json" };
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

  it("refuses a bot where a thread holds its owner's conversation id, and never moves a keyed thread, which its bot finds again", async () => {
    await withActor("conv-find", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-find");
      for (const id of [BOT, PLAIN]) await org.createSession(a, { id });
      // A client chose the id this bot's conversation with its owner would have: no bot is made, and the thread is untouched.
      const squatted = conversationId(PLAIN, personKey("usr_a"));
      await org.createSession(member("usr_b", "conv-find"), { id: squatted });
      const before = row(sql, squatted);
      const taken = { error: { code: "refused", reason: "conversation_taken" } };
      expect(await org.mutate(a, { name: "thread.bot", args: { sid: PLAIN, bot: true }, idem: "t1" })).toMatchObject(taken);
      expect(await org.writeBot(a, { op: "from", from: PLAIN }, { idem: "t2" })).toMatchObject({ ok: false, code: "refused", reason: "conversation_taken" });
      expect([row(sql, PLAIN).bot, row(sql, squatted)]).toEqual([0, before]);
      // The same for another key: refused where it is asked, and the hourly pass leaves it.
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const other = conversationId(BOT, "user:usr_b");
      await org.createSession(member("usr_b", "conv-find"), { id: other });
      expect(() => transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "user:usr_b", { firstInput: "Hello" }))).toThrow(ConversationIdTaken);
      expect(conversationFree(sql, row(sql, BOT), "user:usr_b")).toBe(false);
      expect(row(sql, other)).toMatchObject({ owner: "usr_b", parent_session: null, conversation_key: null });

      // A keyed thread stays beneath its thread while that is no bot, so making it a bot again finds it, as the bot now is.
      const mine = conversationId(BOT, personKey("usr_a"));
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: false }, idem: "b2" });
      const no = { error: { code: "refused", reason: "is_conversation" } };
      expect(await org.mutate(a, { name: "thread.place", args: { sid: mine, parent: PLAIN }, idem: "p1" })).toMatchObject(no);
      expect(await org.mutate(a, { name: "thread.place", args: { sid: mine, parent: null }, idem: "p2" })).toMatchObject(no);
      expect(await org.mutate(a, { name: "thread.place", args: { sid: PLAIN, parent: mine }, idem: "p3" })).toMatchObject(no);
      // Un-made, it is a thread of its own to the API, which says no conversation of it.
      expect(await org.getSession(a, mine)).toMatchObject({ ok: true, session: { parentSession: BOT, conversation: null } });
      expect(await org.patchSession(a, mine, { access: { mode: "owner" } })).toMatchObject({ ok: true });
      expect(await org.mutate(a, { name: "thread.done", args: { sid: mine }, idem: "d1" })).not.toHaveProperty("error");
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b3" });
      expect(row(sql, mine)).toMatchObject({ parent_session: BOT, done_at: null, audience: row(sql, BOT).audience, writers: row(sql, BOT).writers });
      expect(sql.exec("SELECT id FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL", BOT)).toHaveLength(1);
    });
  });

  it("takes a person's answer to a need the self raised before it was a bot in their conversation, and tells the self", async () => {
    await withActor("conv-need", async (org, fakes, sql) => {
      const a = member("usr_a", "conv-need");
      await org.createSession(a, { id: BOT });
      sql.exec("UPDATE session SET owner_name = 'Ada' WHERE id = ?", BOT);
      const raised = await org.mutate(agentOf(a, BOT), { name: "thread.attention", args: { sid: BOT, what: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }, idem: "n1" });
      expect(raised).not.toHaveProperty("error");
      await org.mutate(agentOf(a, BOT), { name: "thread.attention", args: { sid: BOT, what: "And then?" }, idem: "n1b" });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const [need, second] = sql.exec<{ id: string }>("SELECT id FROM need WHERE session_id = ? AND state = 'open' ORDER BY rowid", BOT) as [{ id: string }, { id: string }];
      fakes.calls.length = 0;
      expect(await org.mutate(a, { name: "need.answer", args: { needId: need.id, option: 0, text: "On Friday" }, idem: "n2" })).not.toHaveProperty("error");
      await org.drain();
      expect(sql.exec("SELECT id FROM need WHERE id = ? AND state = 'open'", need.id)).toHaveLength(0);
      const turns = fakes.calls.filter((c) => c[0] === "SessionLog.accept" && (c[1] as { kind: string }).kind === "turn") as unknown as [string, { session?: string; body: { input: string } }, Principal, ...unknown[]][];
      // The person's turn is in their conversation, never at the self; the self's is the platform's, saying what was answered.
      const theirs = turns.filter((c) => c[2].kind !== "platform");
      // It answers that need alone: one open in the conversation is not closed by it (feed.ts reads the cause).
      expect((theirs[0]![1] as unknown as { cause?: string }).cause).toBe(`answer:${need.id}`);
      const told = turns.filter((c) => c[2].kind === "platform");
      expect(theirs.map((c) => c[1].body.input)).toEqual([
        "An answer to a need on the bot's own thread, given from its card and delivered here, to this person's conversation:\nThe question: Ship it?\nThe choice pressed: Yes\nWhat they typed: On Friday",
      ]);
      expect(told).toHaveLength(1);
      expect(told[0]![1].body.input).toContain("Ship it?");
      expect(told[0]![1].body.input).toContain("Yes");
      expect(told[0]![1].body.input).toContain("On Friday");
      // The same when the answer is what starts their conversation: its first turn carries the cause.
      sql.exec("DELETE FROM session WHERE id = ?", conversationId(BOT, personKey("usr_a")));
      fakes.calls.length = 0;
      expect(await org.mutate(a, { name: "need.answer", args: { needId: second.id, text: "Next week" }, idem: "n3" })).not.toHaveProperty("error");
      await org.drain();
      const first = fakes.calls.filter((c) => c[0] === "SessionLog.accept" && (c[1] as { kind: string }).kind === "turn" && (c[2] as Principal).kind !== "platform");
      expect(first.map((c) => (c[1] as { cause?: string }).cause)).toEqual([`answer:${second.id}`]);
    });
  });

  it("ends, reopens and deletes a bot's conversations with it, whichever way it is asked", async () => {
    await withActor("conv-life", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-life");
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const mine = conversationId(BOT, personKey("usr_a"));
      const done = (ids: string[]) => ids.map((id) => row(sql, id).done_at !== null);
      // Done and then Reopen, not Undo.
      expect(await org.mutate(a, { name: "thread.done", args: { sid: BOT }, idem: "d1" })).not.toHaveProperty("error");
      expect(done([BOT, mine])).toEqual([true, true]);
      // The hourly pass makes nothing of a bot that is Done, however often it runs.
      const pass = () => transact(sql, Date.now(), (tx) => convertBots(tx, (s) => void runMutation(tx, platformPrincipal("conv-life"), "thread.bot", { sid: s.id, bot: false })));
      pass();
      pass();
      expect(done([BOT, mine])).toEqual([true, true]);
      expect(await org.mutate(a, { name: "thread.reopen", args: { sid: BOT }, idem: "o1" })).not.toHaveProperty("error");
      expect(done([BOT, mine])).toEqual([false, false]);
      pass();
      pass();
      expect(sql.exec("SELECT id FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL", BOT)).toHaveLength(1);
      // The API's archive is the same.
      expect(await org.patchSession(a, BOT, { archived: true })).toMatchObject({ ok: true });
      expect(await org.patchSession(a, BOT, { archived: false })).toMatchObject({ ok: true });
      expect(done([BOT, mine])).toEqual([false, false]);

      // Un-made and undone: it is a bot again by the one way a thread becomes one, with the conversation it had.
      const unmade = await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: false }, idem: "b2" });
      await org.mutate(a, { name: "thread.done", args: { sid: mine }, idem: "d2" });
      expect(await org.mutate(a, { name: "undo", args: { opId: (unmade as { opId: string }).opId }, idem: "u1" })).not.toHaveProperty("error");
      expect([row(sql, BOT).bot, isConversation(sql, row(sql, mine)), row(sql, mine).done_at]).toEqual([1, true, null]);

      // Deleting it asks about the work beneath it, never about a conversation, and keeps no conversation.
      await org.createSession(agentOf(a, BOT), { id: UNDER, input: "Look" });
      expect(await org.mutate(a, { name: "thread.delete", args: { sid: BOT }, idem: "x1" })).toMatchObject({ error: { code: "refused", reason: "choose_threads", threads: [UNDER] } });
      expect(await org.mutate(a, { name: "thread.delete", args: { sid: BOT, threads: "keep" }, idem: "x2" })).not.toHaveProperty("error");
      expect([readSession(sql, BOT), readSession(sql, mine)]).toEqual([null, null]);
      expect(row(sql, UNDER).parent_session).toBeNull();
    });
  });

  it("makes the owner's conversation with a new bot, and sends who may write to every thread beneath a bot when it becomes or stops being one", async () => {
    await withActor("conv-create", async (org, fakes, sql) => {
      const a = member("usr_a", "conv-create");
      expect(await org.createSession(a, { id: BOT, input: "Look after releases" })).toMatchObject({ ok: true });
      expect(await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b0" })).not.toHaveProperty("error");
      const mine = conversationId(BOT, personKey("usr_a"));
      expect(row(sql, mine)).toMatchObject({ parent_session: BOT, conversation_key: "user:usr_a" });
      expect(await org.createSession(a, { id: PLAIN })).toMatchObject({ ok: true });

      await org.createSession(agentOf(a, BOT), { id: UNDER, input: "Look" });
      await org.createSession(agentOf(a, UNDER), { id: DEEP, input: "Deeper" });
      await org.drain();
      for (const bot of [false, true]) {
        fakes.calls.length = 0;
        await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot }, idem: `r${bot}` });
        await org.drain();
        const sent = new Set(fakes.calls.filter((c) => c[0] === "SessionLog.setAccess").map((c) => JSON.stringify(c)).flatMap((c) => [BOT, mine, UNDER, DEEP].filter((id) => c.includes(id))));
        expect([...sent].sort()).toEqual([BOT, mine, UNDER, DEEP].sort());
      }
    });
  });

  it("opens a bot that was Done before it had conversations with its owner's, deletes keyed threads with whatever they are beneath, and undoes a change of writers on every conversation", async () => {
    await withActor("conv-late", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-late");
      // A bot from before the change, Done: no conversation. Reopened, it has its owner's at once.
      await org.createSession(a, { id: BOT });
      sql.exec("UPDATE session SET bot = 1, done_at = 5, done_by = 'user:usr_a' WHERE id = ?", BOT);
      const mine = conversationId(BOT, personKey("usr_a"));
      expect(await org.mutate(a, { name: "thread.reopen", args: { sid: BOT }, idem: "o1" })).not.toHaveProperty("error");
      expect(row(sql, mine)).toMatchObject({ parent_session: BOT, done_at: null });

      // Writers granted, a conversation made meanwhile, the grant undone: no conversation keeps the writer.
      const granted = await org.mutate(a, { name: "thread.writers", args: { sid: BOT, writers: ["user:usr_a", "user:usr_b"] }, idem: "w1" });
      const later = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "user:usr_b")).s.id;
      expect(row(sql, later).writers).toBe(row(sql, BOT).writers);
      expect(await org.mutate(a, { name: "undo", args: { opId: (granted as { opId: string }).opId }, idem: "u1" })).not.toHaveProperty("error");
      expect([mine, later].map((id) => row(sql, id).writers)).toEqual(Array(2).fill(row(sql, BOT).writers));
      expect(row(sql, BOT).writers).not.toContain("usr_b");

      // Un-made with a restricted writer on an org audience, a conversation set otherwise meanwhile: made a bot again, it is as its bot is, exactly.
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: false }, idem: "b2" });
      sql.exec("UPDATE session SET audience = 'org', writers = '[\"user:usr_a\",\"user:usr_c\"]' WHERE id = ?", BOT);
      await org.mutate(a, { name: "thread.done", args: { sid: mine }, idem: "d1" });
      const remade = await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b3" });
      expect(row(sql, mine)).toMatchObject({ audience: "org", writers: '["user:usr_a","user:usr_c"]', done_at: null });
      // Undo of re-making gives the keyed thread back as it was: ended.
      expect(await org.mutate(a, { name: "undo", args: { opId: (remade as { opId: string }).opId }, idem: "u2" })).not.toHaveProperty("error");
      expect([row(sql, BOT).bot, row(sql, mine).done_at !== null]).toEqual([0, true]);

      // The former bot, with its keyed threads, placed under another thread that is then deleted with what is beneath it.
      await org.createSession(a, { id: PLAIN });
      expect(await org.mutate(a, { name: "thread.place", args: { sid: BOT, parent: PLAIN }, idem: "p1" })).not.toHaveProperty("error");
      expect(await org.mutate(a, { name: "thread.delete", args: { sid: PLAIN, threads: "delete" }, idem: "x1" })).not.toHaveProperty("error");
      expect([PLAIN, BOT, mine, later].map((id) => readSession(sql, id))).toEqual(Array(4).fill(null));
    });
  });

  const parse = (j: string) => JSON.parse(j) as unknown;

  it("gives a keyed thread back to who read and wrote it when making its bot again is undone", async () => {
    await withActor("conv-share", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-share");
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "made" });
      const mine = conversationId(BOT, personKey("usr_a"));
      expect(await org.patchSession(a, BOT, { access: { mode: "org", people: [] } })).not.toHaveProperty("error");
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: false }, idem: "b1" });
      // The former conversation is made its owner's alone; made a bot again, it is shared as the bot is; undone, it is theirs alone again.
      expect(await org.patchSession(a, mine, { access: { mode: "owner", people: [] } })).not.toHaveProperty("error");
      const alone = [row(sql, mine).audience, row(sql, mine).writers];
      expect(alone[0]).not.toBe(row(sql, BOT).audience);
      const remade = await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b2" });
      expect([row(sql, mine).audience, row(sql, mine).writers]).toEqual([row(sql, BOT).audience, row(sql, BOT).writers]);
      expect(await org.mutate(a, { name: "undo", args: { opId: (remade as { opId: string }).opId }, idem: "u1" })).not.toHaveProperty("error");
      expect([row(sql, BOT).bot, row(sql, mine).audience, row(sql, mine).writers]).toEqual([0, ...alone]);
    });
  });

  it("keeps a conversation open or ended as its bot is through Reopen asked of it, an Undo that leaves the bot's row, and the hourly pass", async () => {
    await withActor("conv-step", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-step");
      const run = async (name: string, args: Record<string, unknown>) => (await org.mutate(a, { name: name as never, args, idem: crypto.randomUUID() })) as { opId: string };
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "made" });
      const mine = conversationId(BOT, personKey("usr_a"));
      const ended = () => [BOT, mine].map((id) => row(sql, id).done_at !== null);

      // Reopen asked of the conversation is asked of its bot: one op, and its Undo ends both again.
      await run("thread.done", { sid: BOT });
      const opened = await run("thread.reopen", { sid: mine });
      expect(ended()).toEqual([false, false]);
      expect(await run("undo", { opId: opened.opId })).not.toHaveProperty("error");
      expect(ended()).toEqual([true, true]);

      // Opened, ended and opened again: Undo of the first opening, leaving what changed since, leaves the bot's row and so its conversation's.
      const first = await run("thread.reopen", { sid: BOT });
      await run("thread.done", { sid: BOT });
      sql.exec("UPDATE session SET brought_back_at = 1 WHERE id = ?", BOT);
      await run("thread.reopen", { sid: BOT });
      await run("undo", { opId: first.opId, resolution: "rest" });
      expect(ended()).toEqual([false, false]);

      // Whatever left one out of step, the hourly pass puts right.
      sql.exec("UPDATE session SET done_at = 5 WHERE id = ?", mine);
      await org.alarm();
      expect(ended()).toEqual([false, false]);
      // And so does Reopen asked of it, though its bot was open already.
      sql.exec("UPDATE session SET done_at = 5 WHERE id = ?", mine);
      await run("thread.reopen", { sid: mine });
      expect(ended()).toEqual([false, false]);
    });
  });

  it("undoes a Reopen from beneath a conversation, and under `rest` leaves what a Done closed on a conversation it leaves ended", async () => {
    await withActor("conv-beneath", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-beneath");
      const run = async (name: string, args: Record<string, unknown>) => {
        const r = await org.mutate(a, { name: name as never, args, idem: crypto.randomUUID() });
        expect(r).not.toHaveProperty("error");
        return (r as { opId: string }).opId;
      };
      const ended = (...ids: string[]) => ids.map((id) => row(sql, id).done_at !== null);
      await org.createSession(a, { id: BOT });
      await run("thread.bot", { sid: BOT, bot: true });
      const mine = conversationId(BOT, personKey("usr_a"));
      // Nothing is placed beneath a conversation (placement.ts), so this one is put there as a row: Reopen and Undo hold all the same.
      await org.createSession(a, { id: UNDER });
      sql.exec("UPDATE session SET parent_session = ?, audience = ?, writers = ? WHERE id = ?", mine, row(sql, BOT).audience, row(sql, BOT).writers, UNDER);

      // Reopened from beneath, the conversation is open because its bot is: a plain Undo ends all three again.
      await run("thread.done", { sid: BOT });
      const opened = await run("thread.reopen", { sid: UNDER });
      expect(ended(BOT, mine, UNDER)).toEqual([false, false, false]);
      await run("undo", { opId: opened });
      expect(ended(BOT, mine, UNDER)).toEqual([true, true, true]);
      await run("thread.reopen", { sid: UNDER });

      // A Done closes a question open in the conversation. The bot's row changes after; Undo of the rest opens the thread
      // beneath and leaves the bot ended, its conversation with it, and the question closed.
      sql.exec("INSERT INTO need (id, session_id, what, options, state, at_seq, created_at, version, audience) VALUES ('need_1', ?, 'Which?', '[]', 'open', 4, 5, 1, 'org')", mine);
      const done = await run("thread.done", { sid: BOT });
      sql.exec("UPDATE session SET outcome = 'since' WHERE id = ?", BOT);
      await run("undo", { opId: done, resolution: "rest" });
      expect(ended(BOT, mine, UNDER)).toEqual([true, true, false]);
      expect(sql.exec("SELECT state FROM need WHERE id = 'need_1'")[0]).toEqual({ state: "void" });
    });
  });

  it("leaves a conversation shared as its bot is when an Undo of an Undo replays an older sharing", async () => {
    await withActor("conv-replay", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-replay");
      const run = async (name: string, args: Record<string, unknown>) => {
        const r = await org.mutate(a, { name: name as never, args, idem: crypto.randomUUID() });
        expect(r).not.toHaveProperty("error");
        return (r as { opId: string }).opId;
      };
      const access = (id: string) => [row(sql, id).audience, row(sql, id).writers];
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "made" });
      const mine = conversationId(BOT, personKey("usr_a"));
      const alone = access(BOT);
      // Un-made and shared with everyone, its keyed thread left its owner's; made a bot again, and that undone.
      await run("thread.bot", { sid: BOT, bot: false });
      expect(await org.patchSession(a, BOT, { access: { mode: "org", people: [] } })).not.toHaveProperty("error");
      const remade = await run("thread.bot", { sid: BOT, bot: true });
      const undone = await run("undo", { opId: remade });
      expect(access(mine)).toEqual(alone);
      // Its owner's alone again, and a bot again; then the Undo undone, which would replay the sharing with everyone.
      expect(await org.patchSession(a, BOT, { access: { mode: "owner", people: [] } })).not.toHaveProperty("error");
      await run("thread.bot", { sid: BOT, bot: true });
      await run("undo", { opId: undone });
      expect([row(sql, BOT).bot, access(BOT), access(mine)]).toEqual([1, alone, alone]);
    });
  });

  it("puts back at Undo a conversation's writers and Done only by its bot's op, and by a bot's op only what is its conversation now", async () => {
    await withActor("conv-undo", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-undo");
      const run = async (name: string, args: Record<string, unknown>) => {
        const r = await org.mutate(a, { name: name as never, args, idem: crypto.randomUUID() });
        expect(r).not.toHaveProperty("error");
        return (r as { opId: string }).opId;
      };
      const undo = (opId: string, resolution?: string) => org.mutate(a, { name: "undo", args: { opId, resolution }, idem: crypto.randomUUID() });
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "made" });
      const mine = conversationId(BOT, personKey("usr_a"));
      const [open, wide] = ['["user:usr_a"]', '["user:usr_a","user:usr_b"]'];
      await run("thread.writers", { sid: BOT, writers: ["user:usr_a"] });

      // Un-made, its keyed thread is an ordinary one: another is let write there, then not. Made a bot again, that
      // thread is its conversation, and the Undo of its own op would let the other in beside a bot that does not.
      await run("thread.bot", { sid: BOT, bot: false });
      await run("thread.writers", { sid: mine, writers: ["user:usr_a", "user:usr_b"] });
      const revoked = await run("thread.writers", { sid: mine, writers: ["user:usr_a"] });
      await run("thread.bot", { sid: BOT, bot: true });
      for (const resolution of [undefined, "force", "rest"]) expect(await undo(revoked, resolution)).toMatchObject({ error: { code: "refused", reason: "changed" } });
      expect([BOT, mine].map((id) => row(sql, id).writers)).toEqual([open, open]);

      // The bot's own op: a writer added and taken away. The bot is un-made, the keyed thread deleted, and a thread of
      // nobody's conversation has its id. Undo of the bot's op puts the bot's row back and leaves that thread alone.
      await run("thread.writers", { sid: BOT, writers: ["user:usr_a", "user:usr_b"] });
      const taken = await run("thread.writers", { sid: BOT, writers: ["user:usr_a"] });
      expect(parse(sql.exec<{ fields: string }>("SELECT fields FROM op WHERE id = ?", taken)[0]!.fields)).toMatchObject({ conversations: [mine] });
      await run("thread.bot", { sid: BOT, bot: false });
      await run("thread.delete", { sid: mine });
      await org.createSession(a, { id: mine });
      await run("thread.writers", { sid: mine, writers: ["user:usr_a"] });
      expect(await undo(taken)).not.toHaveProperty("error");
      expect([BOT, mine].map((id) => row(sql, id).writers)).toEqual([wide, open]);
    });
  });

  it("starts nothing beneath a thread with a conversation's key from a schedule, and ends what was scheduled on it when its bot is one again", async () => {
    await withActor("conv-schedule", async (org, _fakes, sql) => {
      const a = member("usr_a", "conv-schedule");
      const run = (name: string, args: Record<string, unknown>) => org.mutate(a, { name: name as never, args, idem: crypto.randomUUID() });
      const set = (type: string) => run("schedule.set", { sid: mine, when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" }, input: "Look", action: { type } });
      await org.createSession(a, { id: BOT });
      await run("thread.bot", { sid: BOT, bot: true });
      const mine = conversationId(BOT, personKey("usr_a"));
      await run("thread.bot", { sid: BOT, bot: false });
      const on = () => sql.exec<{ id: string; status: string }>("SELECT id, status FROM schedule WHERE session_id = ?", mine);

      // Its keyed thread is a thread of its own now, and still has nothing beneath it: not a schedule's runs either.
      expect(await set("session")).toMatchObject({ error: { code: "refused", reason: "is_conversation" } });
      expect(await set("turn")).not.toHaveProperty("error");
      expect(on()).toMatchObject([{ status: "active" }]);
      // One that asks for a thread all the same (a row from before this was refused) fails its run and starts none.
      sql.exec("UPDATE schedule SET action = 'session' WHERE session_id = ?", mine);
      expect(await run("schedule.fire", { sid: mine, scheduleId: on()[0]!.id })).not.toHaveProperty("error");
      expect(sql.exec("SELECT status, error FROM schedule_run")).toMatchObject([{ status: "failed", error: expect.stringContaining("is_conversation") }]);
      expect(sql.exec("SELECT id FROM session WHERE parent_session = ?", mine)).toEqual([]);

      // A bot again, the thread is its conversation, whose schedules are the bot's: this one ends, and Undo sets it going again.
      const remade = (await run("thread.bot", { sid: BOT, bot: true })) as { opId: string };
      expect(on()).toMatchObject([{ status: "ended" }]);
      expect(await run("undo", { opId: remade.opId })).not.toHaveProperty("error");
      expect([row(sql, BOT).bot, on()[0]!.status]).toEqual([0, "active"]);
    });
  });

  it("quotes the talk from before only to the owner's conversation, and takes no reserved word for a key", async () => {
    await withActor("conv-earlier", async (org, fakes, sql) => {
      const a = member("usr_a", "conv-earlier");
      await org.createSession(a, { id: BOT });
      sql.exec("UPDATE session SET summary = json_set(summary, '$.lastSeq', 41) WHERE id = ?", BOT);
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const other = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "client-key")).s.id;
      const theirs = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), "user:usr_b")).s.id;
      expect(earlierFrom(sql, conversationId(BOT, personKey("usr_a")))).toEqual({ bot: BOT, seq: 41 });
      expect([earlierFrom(sql, other), earlierFrom(sql, theirs)]).toEqual([null, null]);
      expect(await org.start(agentOf(a, other), other)).not.toHaveProperty("earlier");
      // What people said and what it answered is quoted; what an agent or the platform sent it is nobody's words.
      const said = (seq: number, via: string, name: string, input: string) => ({ seq, type: "message.received", createdAt: "2027-01-04T08:00:00.000Z", actor: { id: name, name, via, client: null }, data: { input } });
      fakes.events = async () => ({ ok: true, events: [said(1, "app", "Ada", "Hello"), said(2, "agent", "cs_x", "A thread reports"), said(3, "system", "OpenComputer", "A notice"), { seq: 4, type: "turn.completed", createdAt: "2027-01-04T08:01:00.000Z", actor: null, data: { text: "Hi Ada" } }] }) as never;
      const mine = conversationId(BOT, personKey("usr_a"));
      expect(((await org.start(agentOf(a, mine), mine)) as { earlier?: { who: string | null; text: string }[] }).earlier?.map((q) => [q.who, q.text])).toEqual([["Ada", "Hello"], [null, "Hi Ada"]]);
      expect(["me", ".", "..", "", "a b", "x".repeat(129)].map(isClientKey)).toEqual(Array(6).fill(false));
      expect(["me2", "ticket-41", "a.b_c"].map(isClientKey)).toEqual(Array(3).fill(true));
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
      // The whole answer, which the runner's own test parses from the same file (computer/src/runner/start-block.test.ts).
      expect({ ...(start as object), at: answer.at }).toEqual(answer);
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
