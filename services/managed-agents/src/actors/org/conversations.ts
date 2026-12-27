// A bot's conversations (design 028 1, 3.4, 4.5): the threads directly beneath a bot's own thread, one per person or
// Slack thread or client's key, in which the bot talks. Its own thread, the self, takes no person's words.
//
// Invariants:
// - a conversation's id follows from its bot and its key, so two callers at once make one row, and a link to it holds
//   whoever made it;
// - it is made with its bot's owner, audience, writers and settings, and those of the bot are applied to each from then
//   on (`eachConversation`): a person reaches a conversation exactly as they reach its bot;
// - making one starts no process: its computer holds its row, and its runner comes up with the first message;
// - a row with a key beneath a thread that is not a bot is an ordinary thread (records.ts `isConversation`). Made a bot
//   again, the thread finds its conversations by their ids.
//
// Not here yet: a bot of a thread in Slack. Moving that binding to a conversation (4.5, steps 2 and 3) waits on the
// machine without Slack (design 029), so there is no such bot: `thread.bot` refuses one (`slack_thread`), and the
// hourly pass un-makes any from before (`convertBots`).

import type { Origin } from "../../api-objects/objects.js";
import { crockfordNow } from "../../ids/slack-ids.js";
import { firstTurnId } from "../../ids/session-ids.js";
import type { Sql } from "../../durable/sql.js";
import { parse } from "./parse-json.js";
import { readSession, type SessionRec } from "./records.js";
import { startThread } from "./start-thread.js";
import { emptySummary, summaryOf } from "./summary.js";
import type { StartInput, Tx } from "./tx.js";

/** A conversation's session id, from its bot and its key: `cs_` + 16. */
export const conversationId = (bot: string, key: string): string => `cs_${crockfordNow(`bot-conversation\0${bot}\0${key}`, 16)}`;

/** The key of the conversation a person has with a bot, by their member id. */
export const personKey = (member: string): string => `user:${member}`;

/** A key a client may choose (design 028 7.6): the platform's own have a colon, which these cannot. */
export const isClientKey = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(v);

/**
 * A bot's own thread that has conversations: it takes no person's turn, raises no need, and what is addressed to it
 * goes to a conversation.
 */
export const isSelf = (s: Pick<SessionRec, "bot" | "parent_session">): boolean => s.bot === 1 && s.parent_session === null;

/** A bot's conversations, the oldest first; none for a thread that is not a self. */
export function conversationsOf(sql: Sql, bot: SessionRec): SessionRec[] {
  if (!isSelf(bot)) return [];
  return sql.exec<SessionRec>("SELECT * FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL ORDER BY created_at, id", bot.id);
}

/** The self a conversation is of; null for any other thread. */
export function selfOf(sql: Sql, s: Pick<SessionRec, "conversation_key" | "parent_session">): SessionRec | null {
  if (s.conversation_key === null || s.parent_session === null) return null;
  const parent = readSession(sql, s.parent_session);
  return parent && isSelf(parent) ? parent : null;
}

/** The threads a conversation's agent reaches as its bot does (5.1): the self's, by whichever of the two the principal names. */
export function agentsOf(sql: Sql, bot: SessionRec): string[] {
  return [`agent:${bot.id}`, ...conversationsOf(sql, bot).map((c) => `agent:${c.id}`)];
}

/** The id a conversation would have is held by a thread that is not one (a client chose it at create). */
export class ConversationIdTaken extends Error {
  constructor(readonly id: string) {
    super(`conversation id taken: ${id}`);
  }
}

/**
 * The conversation of `bot` with `key`, made if there is none (3.4). `first`: a message to begin or go on with, from
 * `first.as`; without one a new conversation is idle. `bot` is a self: the caller has checked.
 */
export function conversationOf(tx: Tx, bot: SessionRec, key: string, first: StartInput = {}): { s: SessionRec; made: boolean } {
  const id = conversationId(bot.id, key);
  const found = readSession(tx.sql, id);
  if (!found) {
    const from = parse<Origin>(bot.origin, { type: "api", client: null, slack: null });
    const s = startThread(
      tx,
      {
        id,
        owner: bot.owner,
        ownerName: bot.owner_name,
        ownerEmail: bot.owner_email,
        origin: { type: from.type === "slack" ? "api" : from.type, client: from.client, slack: null },
        machine: bot.machine,
        createdBy: "platform",
        placedBy: null,
        writers: parse<"members" | string[]>(bot.writers, "members"),
        summary: emptySummary(summaryOf(bot).settings ?? {}, null),
        audience: bot.audience,
        parentSession: bot.id,
        doneAt: bot.done_at,
        conversationKey: key,
      },
      first.firstInput === undefined ? { idle: true } : first,
    );
    // What is beneath the bot is this one's to reach as well (who-may.ts `reach`).
    for (const under of tx.sql.exec<{ id: string }>("SELECT id FROM session WHERE parent_session = ? AND conversation_key IS NULL", bot.id)) tx.sendAccess(under.id);
    return { s, made: true };
  }
  // The id is this bot's and this key's alone (it is derived from both), and only this function writes a key: a thread
  // found under it without the key was made by a client that chose the id. It is not adopted; the caller's transaction ends.
  if (found.conversation_key !== key) throw new ConversationIdTaken(id);
  // One from before the thread was last un-made, which was an ordinary thread meanwhile: where it was, open as the
  // bot is, and shared as the bot is, whatever was done to it since. There is one conversation for a key, so it is this one.
  const back: Record<string, unknown> = {};
  if (found.audience !== bot.audience) back.audience = bot.audience;
  if (found.writers !== bot.writers) back.writers = bot.writers;
  if (found.parent_session !== bot.id) Object.assign(back, { parent_session: bot.id, position: tx.now });
  if (found.bot === 1) back.bot = 0;
  if (found.done_at !== null && bot.done_at === null) Object.assign(back, { done_at: null, outcome: null, done_by: null, earlier_at: null });
  const columns = Object.keys(back);
  if (columns.length > 0) {
    tx.sql.exec(`UPDATE session SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, ...columns.map((c) => back[c] ?? null), id);
    tx.stamp("session", id);
    tx.sendAccess(id);
    tx.sendAccess(bot.id);
  }
  if (first.firstInput !== undefined) {
    const turn = { input: first.firstInput, ifBusy: "queue", ...(first.attachments?.length ? { attachments: first.attachments } : {}) };
    tx.accept(id, { id: first.turnId ?? firstTurnId(id), kind: "turn", body: turn, trace: first.trace, runId: first.runId }, first.as);
  }
  return { s: readSession(tx.sql, id)!, made: false };
}

/**
 * The thread `s` is a bot (4.5), safe to run twice: `thread.bot` runs it, and Org's hourly pass for every bot that
 * has no conversation of its owner. Its owner has a conversation with it, and its log is told it is a self, from
 * when it refuses a person's turn. Nothing is stored for the self's first block: its runner asks at each turn's start.
 */
export function becomeBot(tx: Tx, s: SessionRec): void {
  if (s.parent_session !== null || s.role !== null) return;
  if (s.bot !== 1) {
    tx.sql.exec("UPDATE session SET bot = 1 WHERE id = ?", s.id);
    tx.stamp("session", s.id);
  }
  const self = readSession(tx.sql, s.id)!;
  if (!isSelf(self)) return;
  // Those it had the last time it was one are its again, wherever they were put since.
  for (const c of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE conversation_key IS NOT NULL AND id != ?", conversationId(self.id, personKey(self.owner)))) {
    if (c.id === conversationId(self.id, c.conversation_key!)) conversationOf(tx, self, c.conversation_key!);
  }
  const { made } = conversationOf(tx, self, personKey(self.owner));
  // Where its own log stood: what is above is the talk it had as a thread, which its page shows above the chat (8.3).
  const end = summaryOf(self).lastSeq;
  if (made && end > 0 && self.bot_from_seq === null) {
    tx.sql.exec("UPDATE session SET bot_from_seq = ? WHERE id = ?", end, self.id);
    tx.stamp("session", self.id);
  }
  // Nothing from before it was a bot is handed up: its place in the feed starts at the store's count, which is one
  // for the organization (schema.ts `bot_event`), never at its own newest row. Left as it is for one made a bot again.
  if (self.told === null) {
    const count = tx.sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'bot_event'")[0]?.seq ?? 0;
    tx.sql.exec("UPDATE session SET told = ? WHERE id = ?", count, self.id);
  }
  tx.sendAccess(self.id);
}

/**
 * The hourly pass: every open bot that has no conversation of its owner gets them (`becomeBot`), and a bot of a
 * thread in Slack, which there is none of (the note above), is a thread again, by `unmake`.
 */
export function convertBots(tx: Tx, unmake: (s: SessionRec) => void): void {
  for (const s of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE bot = 1 AND parent_session IS NULL AND role IS NULL")) {
    if (s.slack_thread_key !== null) unmake(s);
    else if (s.done_at === null && !readSession(tx.sql, conversationId(s.id, personKey(s.owner)))) becomeBot(tx, s);
  }
}
