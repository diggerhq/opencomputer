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
import type { BotProposal } from "../../api-objects/bot.js";
import { cursor } from "../../durable/cursor.js";
import type { Sql } from "../../durable/sql.js";
import { crockfordId } from "../../ids/crockford.js";
import type { BotGrantChange } from "../computer/contract.js";
import { isPerson } from "./audience.js";
import type { SummaryOccurrence } from "./contract.js";
import { iso } from "./iso.js";
import type { NeedRec } from "./needs.js";
import { parse } from "./parse-json.js";
import { botOf, chainOf, isConversation, readSession, type Raw, type SessionRec } from "./records.js";
import type { Tx } from "./tx.js";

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

/** An event as a client reads it (7.1). */
export interface BotEvent {
  id: string;
  type: string;
  createdAt: string;
  /** The key; null for work beneath the bot and for the bot's own thread. */
  conversation: string | null;
  sessionId: string;
  turnId: string | null;
  seq: number | null;
  actor: string | null;
  data: Record<string, unknown>;
}

/** A need as the bots API states it (7.1). */
export interface BotNeed {
  id: string;
  sessionId: string;
  conversation: string | null;
  what: string;
  options: { label: string; then?: string }[];
  recommend: number | null;
  holds: string | null;
  state: NeedRec["state"];
  answer: { option?: number; text?: string } | null;
  createdAt: string;
  /** Of a published bot that asks its owner for something it cannot reach. */
  proposal: BotProposal | null;
}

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

/**
 * The key of the conversation a thread is, or that started the work it is; else null. Work a conversation starts is
 * placed beside it, beneath the bot (3.1), so who started a thread says it, not only what the thread is under: for
 * each thread from `s` up, itself when a conversation, else the conversation that created it.
 */
export function conversationKeyOf(sql: Sql, s: SessionRec): string | null {
  for (const t of chainOf(sql, s)) {
    if (isConversation(sql, t)) return t.conversation_key;
    const by = t.created_by.startsWith("agent:") ? readSession(sql, t.created_by.slice("agent:".length)) : null;
    if (by && isConversation(sql, by)) return by.conversation_key;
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
    // Only of a message the feed said was received: this thread's, since a message steered into another carries its id there too.
    const received = o.messageId ? tx.sql.exec<{ n: number }>("SELECT n FROM bot_event WHERE session_id = ? AND message_id = ? AND type = 'message.received'", s.id, o.messageId)[0] : undefined;
    if (!o.messageId || !received) return null;
    // `untold`: its message is in no range fixed so far, so the self is never told of either (hand-up.ts). Decided
    // here, once, from the two cursors; a row never changes, so every later read of the pair agrees.
    const untold = received.n > (feed.bot.telling ?? feed.bot.told ?? 0);
    n = write(tx, feed.bot.id, { ...base, type: "message.withdrawn", messageId: o.messageId, by: o.by, data: { messageId: o.messageId, ...(untold ? { untold: true } : {}) } });
    // Taken back after the self was told of it: the self is told that too.
    handUp = !untold;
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

/** What a published bot can use has changed (bot-grants.ts): one event of its own thread, so its owner's alone, for each change. */
export function grantsChanged(tx: Tx, bot: SessionRec, rev: number, changes: BotGrantChange[]): void {
  changes.forEach(({ change, kind, id, label }, i) =>
    write(tx, bot.id, { key: `${bot.id}:grants:${rev}:${i}`, type: "bot.grants.changed", sessionId: bot.id, by: `user:${bot.owner}`, data: { rev, change, grant: { kind, id, label } }, at: tx.now }),
  );
}

/** A bot was published (publish.ts): one event, of the bot it is of, so its owner's alone. */
export function botPublished(tx: Tx, bot: SessionRec, name: string | null): void {
  const source = bot.published_from;
  if (source === null) return;
  write(tx, source, { key: `${bot.id}:published`, type: "bot.published", sessionId: source, by: `user:${bot.owner}`, data: { bot: bot.id, name }, at: tx.now });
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
    proposal: parse<BotProposal | null>(need.proposal, null),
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

/**
 * The end of a bot's feed as it is now, for its reader (`Bot.cursor`, and a send's answer, 7.4): the store's count, not
 * this bot's newest row, which drops when its newest rows go with their session.
 */
export const feedEnd = (sql: Sql, bot: string, sees?: Sees): string => cursorAt(sql, bot, given(sql), sees);

/** The place after `n`, for its reader: to one who reads a part, the last event of theirs up to it, or none. */
const cursorAt = (sql: Sql, bot: string, n: number, sees?: Sees): string =>
  sees?.part ? cursor.encode("p", ["bot", bot, feedRows(sql, bot, { before: n, limit: 1, sees }).rows[0]?.key ?? ""]) : feedCursor(bot, n);

/** The `n` a cursor of this bot's feed stands after, or null: not this feed's or not this reader's, or ahead of it. */
function placeOf(sql: Sql, bot: string, text: string, sees: Sees): number | null {
  const parts = cursor.read("p", text);
  if (!parts || parts.length !== 3 || parts[0] !== "bot" || parts[1] !== bot) return null;
  const n = parts[2];
  if (sees.part) {
    if (n === "") return 0;
    if (typeof n !== "string") return null;
    const row = sql.exec<{ n: number }>("SELECT n FROM bot_event WHERE key = ? AND bot = ?", n, bot)[0];
    if (row) return feedRows(sql, bot, { before: row.n, limit: 1, sees }).rows[0]?.n === row.n ? row.n : null;
    // Its event went with its thread: the place is still one, so what came after it is read, not passed over. Whether it
    // was this reader's cannot be asked any more, and need not be: what they read from it is theirs alone, and so is the
    // cursor they get. One who makes a key up learns at most that a deleted thread, whose id they know, had that event.
    return sql.exec<{ n: number }>("SELECT n FROM bot_event_gone WHERE key = ? AND bot = ?", n, bot)[0]?.n ?? null;
  }
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= given(sql) ? n : null;
}

const TYPE = /^[a-z]+(\.[a-z]+)*$/;
const TYPE_PREFIX = /^([a-z]+\.)*\*$/;
/** The types one read may name: each is a condition in the one statement. */
export const FEED_TYPES_MAX = 20;
/** Whether each is a type, whole, or a beginning that ends at a dot and `*`. */
export const areFeedTypes = (types: readonly string[]): boolean => types.length <= FEED_TYPES_MAX && types.every((t) => t.length <= 64 && (TYPE.test(t) || TYPE_PREFIX.test(t)));

/**
 * Which events a reader may see: a condition over the table `session`, their source, naming its columns as
 * `session.<column>` (who-may.ts builds it from the caller). A bot one may read can hold work one may not (7.2).
 */
export interface Sees {
  sql: string;
  args: (string | number)[];
  /**
   * They read a part, and are not to learn how much there is beside it: `n` counts every event of the organization, so
   * their cursors name an event of their own instead.
   */
  part?: boolean;
}

export interface FeedRange {
  /** Rows with `n` greater than this, oldest first. */
  after?: number;
  /** Rows with `n` at most this, newest first. */
  before?: number;
  limit: number;
  /** A conversation's key: that conversation's rows alone. */
  conversation?: string;
  /** Types, each exact or a prefix ending in `*`. */
  types?: readonly string[];
  /** Only rows of sessions this holds for; absent, every row (the hand-up's read: the platform's). */
  sees?: Sees;
}

/**
 * The rows of a bot's feed in a range, and whether more lie beyond `limit`. The one SELECT over `bot_event`'s rows.
 * Every filter is in the statement, so a page is cut, and `more` said, of the rows the reader may have.
 */
export function feedRows(sql: Sql, bot: string, q: FeedRange): { rows: BotEventRec[]; more: boolean } {
  const where = ["bot = ?"];
  const args: (string | number)[] = [bot];
  if (q.before !== undefined) (where.push("n <= ?"), args.push(q.before));
  else (where.push("n > ?"), args.push(q.after ?? 0));
  // A conversation's rows, and the needs of work it started, which say whose they are in what they kept (`needOf`).
  if (q.conversation !== undefined)
    (where.push("(session_id IN (SELECT id FROM session WHERE parent_session = ? AND conversation_key = ?) OR (need_id IS NOT NULL AND json_extract(data, '$.need.conversation') = ?))"), args.push(bot, q.conversation, q.conversation));
  if (q.types !== undefined) {
    const any = q.types.map((t) => (t.endsWith("*") ? "substr(type, 1, ?) = ?" : "type = ?"));
    where.push(any.length === 0 ? "0" : `(${any.join(" OR ")})`);
    for (const t of q.types) t.endsWith("*") ? args.push(t.length - 1, t.slice(0, -1)) : args.push(t);
  }
  if (q.sees !== undefined) (where.push(`EXISTS (SELECT 1 FROM session WHERE session.id = bot_event.session_id AND (${q.sees.sql}))`), args.push(...q.sees.args));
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
  /** A cursor, or `latest`: back from the feed's end as it is now. */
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
 * `before`: the events up to that cursor, newest first; `latest`, from the feed's end. The answer's `cursor` continues
 * the way the read went: forward with no more to read it is the feed's end as of this read, so a reader of a sparse
 * filter does not pass the same rows again. The caller has established that `bot` is a bot its caller reads; `sees`
 * leaves out the rows of sessions that caller may not see, and is not optional: a read without it would be every row.
 */
export function feedOf(sql: Sql, bot: string, q: FeedQuery, sees: Sees): FeedPage {
  if (q.after !== undefined && q.before !== undefined) return { ok: false, code: "invalid_request", field: "after" };
  const limit = q.limit ?? FEED_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > FEED_LIMIT_MAX) return { ok: false, code: "invalid_request", field: "limit" };
  if (q.types !== undefined && !areFeedTypes(q.types)) return { ok: false, code: "invalid_request", field: "types" };
  // Read once: the statement below sees no row past it that this count does not cover.
  const end = given(sql);
  const from = q.before ?? q.after;
  const place = from === undefined ? 0 : from === "latest" && q.before !== undefined ? end : placeOf(sql, bot, from, sees);
  if (place === null) return { ok: false, code: "reset", cursor: feedEnd(sql, bot, sees) };
  const back = q.before !== undefined;
  const { rows, more } = feedRows(sql, bot, {
    ...(back ? { before: place } : { after: place }),
    limit,
    ...(q.conversation !== undefined ? { conversation: q.conversation } : {}),
    ...(q.types !== undefined ? { types: q.types } : {}),
    sees,
  });
  const keys = new Map<string, string | null>();
  const last = rows.at(-1);
  // Backward: before the oldest read, which is after the event preceding it. Forward: after the last event read, or,
  // with no more, the end: nothing this read asks for lies between.
  const next = back ? (last === undefined ? place : last.n - 1) : more ? last!.n : Math.max(end, place);
  return { ok: true, events: rows.map((row) => eventOf(sql, row, keys)), cursor: cursorAt(sql, bot, next, sees), hasMore: more };
}
