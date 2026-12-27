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
// Not here yet: a bot bound to a Slack thread. Moving that binding to a conversation is its own step (4.5, steps 2
// and 3), so until it is built such a bot is not converted: `isSelf` is false for it, and with that it has no
// conversations, takes its person's words in its own thread, and is skipped by the hourly pass. `isSelf` is the one
// place that says so.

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
 * goes to a conversation. False for a bot bound to a Slack thread, until that binding can move (the note above).
 */
export const isSelf = (s: Pick<SessionRec, "bot" | "parent_session" | "slack_thread_key">): boolean => s.bot === 1 && s.parent_session === null && s.slack_thread_key === null;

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
  // One from before the thread was last un-made: where it was, and open, as the bot is.
  const back: Record<string, unknown> = {};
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
  conversationOf(tx, self, personKey(self.owner));
  tx.sendAccess(self.id);
}

/** The bots the hourly pass converts: every open one that has no conversation of its owner. */
export function convertBots(tx: Tx): void {
  for (const s of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE bot = 1 AND parent_session IS NULL AND done_at IS NULL AND role IS NULL")) {
    if (isSelf(s) && !readSession(tx.sql, conversationId(s.id, personKey(s.owner)))) becomeBot(tx, s);
  }
}
