// A bot's feed (design 028 3.2, 3.4, 7.3, 7.4): every event in or beneath a bot, written once into `bot_event` in the
// transaction that records the fact, and the one read of it, `feedOf`, for the events route and for the hand-up
// (hand-up.ts).
//
// Invariants:
// - a row is written once or not at all: `INSERT … ON CONFLICT(key) DO NOTHING`. So SessionLog's resend of a summary,
//   and a need's every path, write nothing twice;
// - a row is never updated. What a need or a turn was then is in its `data`;
// - a conversation writes every type; a work thread and the bot's own thread only a turn's failure or stop, needs and
//   asks (3.4). A thread that is neither a bot nor beneath one writes nothing: nothing here runs for it;
// - `n` orders a bot's rows and is never given twice (schema.ts), so a cursor names a place that stays.

import { createHash } from "node:crypto";
import type { BotEvent, BotNeed } from "../../api-objects/bot.js";
import { cursor } from "../../durable/cursor.js";
import type { Sql } from "../../durable/sql.js";
import { crockfordId } from "../../ids/crockford.js";
import { isPerson } from "./audience.js";
import { FEED_TEXT_CHARS, type SummaryOccurrence } from "./contract.js";
import { iso } from "./iso.js";
import type { NeedRec } from "./needs.js";
import { parse } from "./parse-json.js";
import { botOf, chainOf, isConversation, readSession, type Raw, type SessionRec } from "./records.js";
import type { Tx } from "./tx.js";
import type { Sees } from "./who-may.js";

export interface BotEventRec extends Raw {
  n: number;
  bot: string;
  key: string;
  type: string;
  session_id: string;
  seq: number | null;
  turn_id: string | null;
  message_id: string | null;
  need_id: string | null;
  unasked: number | null;
  by: string | null;
  data: string;
  at: number;
}

export type { BotEvent, BotNeed };

/** Where a session's events go: its bot, and whether it is one of the bot's conversations. */
export interface Feed {
  bot: SessionRec;
  conversation: boolean;
}

export const TURN_END_TYPES: readonly string[] = ["message.sent", "turn.silent", "turn.failed", "turn.cancelled"];

/** The feed a session writes to, or null: it is neither a bot nor beneath one. */
export function feedFor(sql: Sql, s: SessionRec): Feed | null {
  const bot = botOf(sql, s);
  return bot ? { bot, conversation: isConversation(sql, s) } : null;
}

/** The key of the conversation a thread is, or that started the work it is part of (7.1); else null. */
export function conversationKeyOf(sql: Sql, s: SessionRec): string | null {
  for (const t of chainOf(sql, s)) {
    if (isConversation(sql, t)) return t.conversation_key;
    // Work a conversation starts is beneath the bot, beside it: who started it says which.
    const starter = t.created_by.startsWith("agent:") ? readSession(sql, t.created_by.slice("agent:".length)) : null;
    if (starter && isConversation(sql, starter)) return starter.conversation_key;
  }
  return null;
}

interface EventIn {
  key: string;
  type: string;
  sessionId: string;
  seq?: number | null;
  turnId?: string | null;
  messageId?: string | null;
  needId?: string | null;
  unasked?: boolean | null;
  by?: string | null;
  data: Record<string, unknown>;
  at: number;
}

/** Write one event. Its `n`, or null when its key was written before. */
function write(tx: Tx, bot: string, e: EventIn): number | null {
  const row = tx.sql.exec<{ n: number }>(
    `INSERT INTO bot_event (bot, key, type, session_id, seq, turn_id, message_id, need_id, unasked, by, data, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO NOTHING RETURNING n`,
    bot,
    e.key,
    e.type,
    e.sessionId,
    e.seq ?? null,
    e.turnId ?? null,
    e.messageId ?? null,
    e.needId ?? null,
    e.unasked === undefined || e.unasked === null ? null : Number(e.unasked),
    e.by ?? null,
    JSON.stringify(e.data),
    e.at,
  )[0];
  return row?.n ?? null;
}

/** What a turn's end is on the feed, from the log's word of it; null for one the feed does not carry. */
function turnEnd(feed: Feed, o: SummaryOccurrence): { type: string; data: Record<string, unknown>; unasked: boolean } | null {
  const unasked = o.personIn !== 1;
  const said = { text: o.text ?? null, truncated: o.truncated === 1, unasked };
  if (o.kind === "turn.failed") return { type: "turn.failed", data: { error: parse<unknown>(o.error ?? null, null) ?? { code: "agent_failed", message: "" }, ...said }, unasked };
  if (o.kind === "turn.cancelled") return { type: "turn.cancelled", data: said, unasked };
  // What it said, or that a person's turn ended with nothing said: of a conversation only. A silent turn nobody was in is not an event.
  if (!feed.conversation) return null;
  if (o.said !== 0 && o.text) return { type: "message.sent", data: { ...said, text: o.text }, unasked };
  return unasked ? null : { type: "turn.silent", data: {}, unasked };
}

/**
 * One occurrence of a session's summary, on its bot's feed (4.1 steps 6 and 7), and the hand-up it owes (4.2 step 1).
 * Called for each occurrence of a summary Org accepts; a repeat writes nothing. Answers the hand-up the row asks for:
 * once its conversation is quiet, or now, or none.
 */
export function occurred(tx: Tx, feed: Feed, s: SessionRec, o: SummaryOccurrence): "quiet" | "now" | null {
  const base = { key: `${s.id}:${o.epoch}:${o.seq}`, sessionId: s.id, seq: o.seq, turnId: o.turnId ?? null, at: o.at };
  let n: number | null = null;
  let handUp = false;
  let end = false;
  if (o.kind === "message.received") {
    // A person's message in a conversation. What the platform or another thread wrote there is not on the feed (7.3).
    if (!feed.conversation || !isPerson(o.by)) return null;
    const messageId = o.messageId ?? o.turnId ?? null;
    n = write(tx, feed.bot.id, { ...base, type: "message.received", messageId, by: o.by, data: { messageId, text: o.text ?? "", truncated: o.truncated === 1 } });
    handUp = true;
  } else if (o.kind === "message.withdrawn") {
    // Only of a message the feed said was received.
    if (!o.messageId || tx.sql.exec("SELECT 1 FROM bot_event WHERE session_id = ? AND message_id = ? AND type = 'message.received'", s.id, o.messageId).length === 0) return null;
    n = write(tx, feed.bot.id, { ...base, type: "message.withdrawn", messageId: o.messageId, by: o.by, data: { messageId: o.messageId } });
  } else if (o.kind === "turn.completed" || o.kind === "turn.failed" || o.kind === "turn.cancelled") {
    const e = turnEnd(feed, o);
    if (!e) return null;
    n = write(tx, feed.bot.id, { ...base, type: e.type, unasked: e.unasked, data: e.data });
    handUp = end = feed.conversation && !e.unasked;
  } else if (o.kind === "ask.opened" || o.kind === "ask.closed") {
    const ask = parse<unknown>(o.ask ?? null, null);
    if (ask === null) return null;
    n = write(tx, feed.bot.id, { ...base, type: o.kind, by: o.by, data: { ask, truncated: o.truncated === 1 } });
  }
  if (n === null || !handUp) return null;
  // A conversation's first turn end is told at once: the self learns there is a new talk while it is new.
  const first = end && tx.sql.exec(`SELECT 1 FROM bot_event WHERE session_id = ? AND n < ? AND unasked = 0 LIMIT 1`, s.id, n).length === 0;
  return first ? "now" : "quiet";
}

/** A person's message the inbox took and the runner refused (4.1 step 4): `message.refused`, once per entry. */
export function refused(tx: Tx, feed: Feed, s: SessionRec, entry: { id: string; by: string; error: string | null; at: string }): void {
  if (!feed.conversation || !isPerson(entry.by) || entry.error === null) return;
  write(tx, feed.bot.id, { key: `${s.id}:inbox:${entry.id}`, type: "message.refused", sessionId: s.id, messageId: entry.id, by: entry.by, data: { messageId: entry.id, reason: entry.error }, at: tx.now });
}

/** A need as the bots API states it, as it stands in its row now. */
export function needOf(sql: Sql, need: NeedRec): BotNeed {
  const s = readSession(sql, need.session_id);
  const answer = parse<unknown>(need.answer, null) as { option?: number; text?: string } | null;
  return {
    id: need.id,
    sessionId: need.session_id,
    conversation: s ? conversationKeyOf(sql, s) : null,
    what: need.what,
    options: (parse<unknown>(need.options, null) as BotNeed["options"] | null) ?? [],
    recommend: need.recommend,
    holds: need.holds,
    state: need.state,
    answer: need.state === "answered" && answer ? { ...(answer.option !== undefined ? { option: answer.option } : {}), ...(answer.text !== undefined ? { text: answer.text } : {}) } : null,
    createdAt: iso(need.created_at),
  };
}

/**
 * A need opened or closed, in or beneath a bot: one row for each, in the transaction that changed the need (3.4).
 * Keyed by the need's opening, since one the platform raises opens again under its id with a new `created_at`.
 */
export function needEvent(tx: Tx, needId: string, which: "opened" | "closed"): void {
  const need = tx.sql.exec<NeedRec>("SELECT * FROM need WHERE id = ?", needId)[0];
  const s = need ? readSession(tx.sql, need.session_id) : null;
  const bot = s ? botOf(tx.sql, s) : null;
  if (!need || !s || !bot) return;
  write(tx, bot.id, {
    key: `need:${need.id}:${need.created_at}:${which}`,
    type: `need.${which}`,
    sessionId: s.id,
    turnId: need.turn_id,
    needId: need.id,
    by: which === "closed" ? need.answered_by : null,
    data: { need: needOf(tx.sql, need) },
    at: tx.now,
  });
}

// ------------------------------------------------------------------ the read

export const FEED_LIMIT_DEFAULT = 100;
export const FEED_LIMIT_MAX = 500;

/** The greatest `n` the organization's feed has given: no cursor is past it. */
const given = (sql: Sql): number => sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'bot_event'")[0]?.seq ?? 0;

/** A place in a bot's feed: after the event `n` and before the next. Opaque to a client; names its feed. */
export const feedCursor = (bot: string, n: number): string => cursor.encode("p", ["bot", bot, n]);

/** The end of a bot's feed as it is now (`Bot.cursor`, and a send's answer, 7.4). */
export function feedEnd(sql: Sql, bot: string): string {
  // The store's count, not this bot's newest row: that one drops when its newest rows go with their session.
  return feedCursor(bot, given(sql));
}

/** The `n` a cursor of this bot's feed stands after, or null: not this feed's, or ahead of it. */
function placeOf(sql: Sql, bot: string, text: string): number | null {
  const parts = cursor.read("p", text);
  if (!parts || parts.length !== 3 || parts[0] !== "bot" || parts[1] !== bot) return null;
  const n = parts[2];
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= given(sql) ? n : null;
}

const TYPE = /^[a-z]+(\.[a-z]+)*$/;
const TYPE_PREFIX = /^([a-z]+\.)*\*$/;

export interface FeedRange {
  /** Rows with `n` greater than this, oldest first. */
  after?: number;
  /** Rows with `n` at most this, newest first. */
  before?: number;
  limit: number;
  /** A conversation's key: that conversation's rows, and the needs of the work it started. */
  conversation?: string;
  /** Types, each exact or a prefix ending in `*`. */
  types?: readonly string[];
  /** The sessions whose rows the reader sees; absent, every one. */
  sees?: Sees;
}

/** The rows of a bot's feed in a range, and whether more lie beyond `limit`. The one SELECT over `bot_event`'s rows. */
export function feedRows(sql: Sql, bot: string, q: FeedRange): { rows: BotEventRec[]; more: boolean } {
  const where = ["bot = ?"];
  const args: (string | number)[] = [bot];
  if (q.before !== undefined) (where.push("n <= ?"), args.push(q.before));
  else (where.push("n > ?"), args.push(q.after ?? 0));
  if (q.conversation !== undefined) {
    where.push("(session_id IN (SELECT id FROM session WHERE parent_session = ? AND conversation_key = ?) OR (need_id IS NOT NULL AND json_extract(data, '$.need.conversation') = ?))");
    args.push(bot, q.conversation, q.conversation);
  }
  if (q.sees !== undefined) (where.push(`EXISTS (SELECT 1 FROM session WHERE session.id = bot_event.session_id AND ${q.sees.sql})`), args.push(...q.sees.args));
  if (q.types !== undefined) {
    const any = q.types.map((t) => (t.endsWith("*") ? "substr(type, 1, ?) = ?" : "type = ?"));
    where.push(any.length === 0 ? "0" : `(${any.join(" OR ")})`);
    for (const t of q.types) t.endsWith("*") ? args.push(t.length - 1, t.slice(0, -1)) : args.push(t);
  }
  const rows = sql.exec<BotEventRec>(`SELECT * FROM bot_event WHERE ${where.join(" AND ")} ORDER BY n ${q.before !== undefined ? "DESC" : "ASC"} LIMIT ?`, ...args, q.limit + 1);
  return { rows: rows.slice(0, q.limit), more: rows.length > q.limit };
}

/** A row as a client reads it. `keys`: the conversation key of each session met, kept across a page. */
export function eventOf(sql: Sql, row: BotEventRec, keys: Map<string, string | null> = new Map()): BotEvent {
  if (!keys.has(row.session_id)) {
    const s = readSession(sql, row.session_id);
    keys.set(row.session_id, s && isConversation(sql, s) ? s.conversation_key : null);
  }
  return {
    id: crockfordId("ev", 20, createHash("sha256").update(row.key).digest()),
    type: row.type,
    createdAt: iso(row.at),
    conversation: keys.get(row.session_id) ?? null,
    sessionId: row.session_id,
    turnId: row.turn_id,
    seq: row.seq,
    actor: isPerson(row.by) ? row.by : null,
    data: (parse<unknown>(row.data, null) as Record<string, unknown> | null) ?? {},
  };
}

export interface FeedQuery {
  after?: string;
  before?: string;
  limit?: number;
  conversation?: string;
  types?: readonly string[];
}

export type FeedPage =
  | { ok: true; events: BotEvent[]; cursor: string; hasMore: boolean }
  /** A cursor that is not this feed's or is ahead of it: `cursor` is the feed's end, to start again from. */
  | { ok: false; code: "reset"; cursor: string }
  | { ok: false; code: "invalid_request"; field: "after" | "limit" | "types" };

/**
 * A page of a bot's feed (7.2, 7.4). `after`: the events past that cursor, oldest first; omitted, from the start.
 * `before`: the events up to that cursor, newest first; `latest` stands for the feed's end. The answer's `cursor` continues the way the read went, and
 * stands where the read did when it returned nothing. The caller has established that `bot` is a bot its caller reads,
 * and gives in `sees` which of the sessions beneath it they read too.
 */
export function feedOf(sql: Sql, bot: string, q: FeedQuery = {}, sees?: Sees): FeedPage {
  if (q.after !== undefined && q.before !== undefined) return { ok: false, code: "invalid_request", field: "after" };
  const limit = q.limit ?? FEED_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > FEED_LIMIT_MAX) return { ok: false, code: "invalid_request", field: "limit" };
  if (q.types !== undefined && !q.types.every((t) => t.length <= 64 && (TYPE.test(t) || TYPE_PREFIX.test(t)))) return { ok: false, code: "invalid_request", field: "types" };
  const from = q.before ?? q.after;
  const place = q.before === "latest" ? given(sql) : from === undefined ? 0 : placeOf(sql, bot, from);
  if (place === null) return { ok: false, code: "reset", cursor: feedEnd(sql, bot) };
  const back = q.before !== undefined;
  const { rows, more } = feedRows(sql, bot, { ...(back ? { before: place } : { after: place }), limit, ...(q.conversation !== undefined ? { conversation: q.conversation } : {}), ...(q.types !== undefined ? { types: q.types } : {}), ...(sees ? { sees } : {}) });
  const keys = new Map<string, string | null>();
  const last = rows.at(-1);
  // Forward: after the last event read. Backward: before the oldest read, which is after the event preceding it.
  const next = last === undefined ? place : back ? last.n - 1 : last.n;
  return { ok: true, events: rows.map((row) => eventOf(sql, row, keys)), cursor: feedCursor(bot, next), hasMore: more };
}

/** What of an event counts toward a hand-up's budget: its words. */
export function wordsOf(row: BotEventRec): number {
  const data = parse<unknown>(row.data, null) as { text?: unknown; need?: { what?: unknown } } | null;
  const text = typeof data?.text === "string" ? data.text.length : 0;
  return Math.min(text + (typeof data?.need?.what === "string" ? data.need.what.length : 0), FEED_TEXT_CHARS);
}
