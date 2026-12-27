// Bots as the API has them (design 028 7): Org's half of `http/api/bot-routes.ts`. Pure functions over `Sql`; a
// refusal is a value.
//
// Invariants:
// - a bot here is an open self (conversations.ts `isSelf`) the caller sees; anything else is `not_found`, also one that
//   was ended, which only the repeat of its ending still finds;
// - a write runs in one transaction with the answer kept for its `Idempotency-Key`, and only an answer that did
//   something is kept: a refusal that would pass later, as a full inbox does, is tried again;
// - it is the same write as the app's: the mutations and `sessions.ts` do the work, and nothing is decided twice.

import type { Bot, BotDoc, BotNeed, Conversation, NeedState } from "../../api-objects/bot.js";
import { byOf, type Principal } from "../../auth/principal.js";
import { cursor } from "../../durable/cursor.js";
import { idem } from "../../durable/idempotency.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import { crockfordId } from "../../ids/crockford.js";
import { INBOX_MAX_WAITING } from "../session-log/contract.js";
import { feedEnd } from "./bot-feed.js";
import type { BotWrite, BotWritten, CreateSession } from "./contract.js";
import { becomeBot, conversationId, conversationOf, isSelf } from "./conversations.js";
import { idemKey } from "./feed.js";
import { iso, isoOrNull } from "./iso.js";
import { IDEM_TTL_MS } from "./limits.js";
import { docOf } from "./mutations/doc.js";
import { runMutation } from "./mutations/run.js";
import { readNeed, shownNeeds, type NeedAnswer, type NeedRec } from "./needs.js";
import { parse } from "./parse-json.js";
import { chainOf, descendantsOf, isConversation, readSession, type SessionRec } from "./records.js";
import { createSession, patchSession, refusal } from "./sessions.js";
import { statusOf, summaryOf } from "./summary.js";
import type { SurfaceSpec } from "../../ids/surface-ids.js";
import { transact, type Tx } from "./tx.js";
import { isMember, ownsSession, seesSession, writesSession } from "./who-may.js";

// ------------------------------------------------------------------ what a caller may reach

const noBot = (): Refusal => refusal("not_found", 404, "No such bot.");
const ownerOnly = (message: string): Refusal => refusal("forbidden", 403, message, { reason: "owner_only" });
const isRefusal = (v: object): v is Refusal => "ok" in v && v.ok === false;

/** The bot of this id, for a reader. */
function botFor(sql: Sql, p: Principal, id: string): SessionRec | Refusal {
  const s = readSession(sql, id);
  return s && isSelf(s) && s.done_at === null && seesSession(sql, p, s) ? s : noBot();
}

/** The bot of this id, for one who writes to it. */
function writable(sql: Sql, p: Principal, id: string): SessionRec | Refusal {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot) || writesSession(sql, p, bot)) return bot;
  return refusal("forbidden", 403, "Only a person who may write to the bot does this.", { reason: "writers_only" });
}

/** The conversation of `bot` with this key, if there is one. */
function conversationWith(sql: Sql, bot: SessionRec, key: string): SessionRec | null {
  const s = readSession(sql, conversationId(bot.id, key));
  return s && s.parent_session === bot.id && s.done_at === null ? s : null;
}

// ------------------------------------------------------------------ rows as the API says them

function botView(sql: Sql, s: SessionRec): Bot {
  const summary = summaryOf(s);
  const doc = docView(sql, s);
  return {
    id: s.id,
    name: s.title ?? summary.agentTitle ?? summary.title ?? null,
    summary: s.page_summary?.trim().split(/\n\s*\n/)[0] || null,
    doc: { rev: doc.rev, at: doc.at },
    cursor: feedEnd(sql, s),
    createdAt: iso(s.created_at),
    lastActiveAt: isoOrNull(s.last_active_at),
  };
}

function docView(sql: Sql, s: SessionRec): BotDoc {
  const doc = docOf(sql, s);
  const saved = sql.exec<{ by: string; at: number }>("SELECT by, at FROM doc_rev WHERE track_id = ? AND rev = ?", doc.key, doc.rev)[0];
  return { text: doc.text, rev: doc.rev, by: saved?.by ?? null, at: isoOrNull(saved?.at ?? null) };
}

/** The conversation `s` is, or the one that started the work it is part of (7.1). */
function keyFor(sql: Sql, s: SessionRec): string | null {
  if (isConversation(sql, s)) return s.conversation_key;
  for (const at of chainOf(sql, s)) {
    const starter = at.created_by.startsWith("agent:") ? readSession(sql, at.created_by.slice("agent:".length)) : null;
    if (starter && isConversation(sql, starter)) return starter.conversation_key;
  }
  return null;
}

/** A need as the API and the feed's events say it. */
export function needView(sql: Sql, need: NeedRec, s: SessionRec): BotNeed {
  const answer = parse<NeedAnswer | null>(need.answer, null);
  return {
    id: need.id,
    sessionId: s.id,
    conversation: keyFor(sql, s),
    what: need.what,
    options: parse<BotNeed["options"]>(need.options, []),
    recommend: need.recommend,
    holds: need.holds,
    state: need.state,
    answer: answer && { ...(answer.option !== undefined ? { option: answer.option } : {}), ...(answer.text !== undefined ? { text: answer.text } : {}) },
    createdAt: iso(need.created_at),
  };
}

/** When a conversation was last written in, by either side. */
const LAST_MESSAGE = "(SELECT MAX(at) FROM bot_event WHERE session_id = session.id AND type IN ('message.received', 'message.sent'))";

function conversationView(sql: Sql, bot: SessionRec, s: SessionRec): Conversation {
  const last = sql.exec<{ at: number | null }>(`SELECT ${LAST_MESSAGE} AS at FROM session WHERE id = ?`, s.id)[0]?.at ?? null;
  return {
    key: s.conversation_key!,
    botId: bot.id,
    sessionId: s.id,
    status: statusOf(summaryOf(s)),
    needs: shownNeeds(sql, s.id).map((n) => needView(sql, n, s)),
    createdAt: iso(s.created_at),
    lastMessageAt: isoOrNull(last),
  };
}

// ------------------------------------------------------------------ reads

export interface PageQuery {
  limit?: number;
  cursor?: string;
}

/** One page of sessions, the latest first by `at` (SQL over `session`), then by id. `list`: what its cursor is of. */
function pageOf(sql: Sql, list: string, where: string, args: unknown[], at: string, q: PageQuery): { rows: SessionRec[]; nextCursor: string | null } | Refusal {
  const limit = q.limit ?? 20;
  let after = "";
  if (q.cursor !== undefined) {
    const place = cursor.read("p", q.cursor);
    if (!place || place[0] !== list || typeof place[1] !== "number" || typeof place[2] !== "string") return refusal("invalid_cursor", 400, "The cursor is not valid for this list.");
    after = "WHERE at < ? OR (at = ? AND id < ?)";
    args = [...args, place[1], place[1], place[2]];
  }
  const rows = sql.exec<SessionRec & { at: number }>(`SELECT * FROM (SELECT session.*, ${at} AS at FROM session WHERE ${where}) ${after} ORDER BY at DESC, id DESC LIMIT ?`, ...args, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { rows: page, nextCursor: rows.length > limit && last ? cursor.encode("p", [list, last.at, last.id]) : null };
}

export function listBots(sql: Sql, p: Principal, q: PageQuery): Reply<{ bots: Bot[]; nextCursor: string | null }> {
  // `isSelf` and `seesSession` as SQL, so that a page is full. An agent sees by what it reaches, which SQL does not say: the few it may see are named.
  const where = ["bot = 1", "parent_session IS NULL", "slack_thread_key IS NULL", "done_at IS NULL", "role IS NULL"];
  const args: unknown[] = [];
  if (isMember(p)) {
    where.push("(audience = 'org' OR owner = ? OR EXISTS (SELECT 1 FROM json_each(session.writers) WHERE value = ?))");
    args.push(p.subject, byOf(p));
  } else if (p.kind === "agent") {
    const seen = sql.exec<SessionRec>(`SELECT * FROM session WHERE ${where.join(" AND ")}`).filter((s) => seesSession(sql, p, s));
    where.push("id IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(seen.map((s) => s.id)));
  }
  const page = pageOf(sql, "bots", where.join(" AND "), args, "COALESCE(last_active_at, created_at)", q);
  return isRefusal(page) ? page : { ok: true, bots: page.rows.map((s) => botView(sql, s)), nextCursor: page.nextCursor };
}

export function getBot(sql: Sql, p: Principal, id: string): Reply<{ bot: Bot }> {
  const bot = botFor(sql, p, id);
  return isRefusal(bot) ? bot : { ok: true, bot: botView(sql, bot) };
}

/** The bot whose feed a caller asked for: `feedOf` reads it. */
export const feedBot = botFor;

export function listConversations(sql: Sql, p: Principal, id: string, q: PageQuery): Reply<{ conversations: Conversation[]; nextCursor: string | null }> {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  const page = pageOf(sql, `conversations:${bot.id}`, "parent_session = ? AND conversation_key IS NOT NULL AND done_at IS NULL", [bot.id], `COALESCE(${LAST_MESSAGE}, created_at)`, q);
  return isRefusal(page) ? page : { ok: true, conversations: page.rows.map((s) => conversationView(sql, bot, s)), nextCursor: page.nextCursor };
}

export function getConversation(sql: Sql, p: Principal, id: string, key: string): Reply<{ conversation: Conversation }> {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  const s = conversationWith(sql, bot, key);
  return s ? { ok: true, conversation: conversationView(sql, bot, s) } : refusal("not_found", 404, "No such conversation.");
}

export function listNeeds(sql: Sql, p: Principal, id: string, conversation?: string): Reply<{ needs: BotNeed[] }> {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  const needs = [bot, ...descendantsOf(sql, bot.id)]
    .filter((s) => s.done_at === null && seesSession(sql, p, s))
    .flatMap((s) => shownNeeds(sql, s.id).map((n) => ({ at: n.created_at, need: needView(sql, n, s) })))
    .filter(({ need }) => conversation === undefined || need.conversation === conversation)
    .sort((a, b) => a.at - b.at || (a.need.id < b.need.id ? -1 : 1));
  return { ok: true, needs: needs.map(({ need }) => need) };
}

export function getDoc(sql: Sql, p: Principal, id: string): Reply<{ doc: BotDoc }> {
  const bot = botFor(sql, p, id);
  return isRefusal(bot) ? bot : { ok: true, doc: docView(sql, bot) };
}

// ------------------------------------------------------------------ writes

/** What Org gives a write beside its body: the same for a retry or not part of what is compared. */
export interface WriteEdge {
  person?: CreateSession["person"];
  trace?: string;
  /** For a bot that is made: its id, its computer and its surfaces, whose ids follow from it. */
  id: string;
  machine: string;
  surfaces: SurfaceSpec[];
}

/** One write, whole or not at all. `hash` is the request's; `key` its `Idempotency-Key`. */
export function write(sql: Sql, now: number, p: Principal, w: BotWrite, key: string | undefined, hash: string, edge: WriteEdge): Reply<BotWritten & { replayed: boolean }> {
  const stored = key === undefined ? null : idemKey(p, `bots:${key}`);
  if (stored !== null) {
    const first = idem.get(sql, stored, hash);
    if (first && "conflict" in first) return refusal("idempotency_conflict", 409, "This Idempotency-Key was used for another request.");
    if (first) return { ...(first.result as { ok: true } & BotWritten), replayed: true };
  }
  // `attempt` takes back what a refused write had done in the functions it calls, each of which ends its own transaction.
  return transact(sql, now, (tx) =>
    tx.attempt((): Reply<BotWritten & { replayed: boolean }> => {
      const out = run(tx, p, w, edge);
      if (!out.ok) return out;
      if (stored !== null) idem.put(sql, stored, hash, out, IDEM_TTL_MS);
      return { ...out, replayed: false };
    }),
  );
}

function run(tx: Tx, p: Principal, w: BotWrite, edge: WriteEdge): Reply<BotWritten> {
  const { sql } = tx;
  switch (w.op) {
    case "create":
      return create(tx, p, w, edge);
    case "from":
      return adopt(tx, p, w.from);
    case "update": {
      const bot = botFor(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      if (!isMember(p) || !ownsSession(p, bot)) return ownerOnly("Only the bot's owner changes it.");
      const { settings, ...rest } = w.patch;
      const changed = patchSession(sql, tx.now, p, bot.id, { ...rest, ...(settings ? { settings: { id: crockfordId("ie"), body: settings, ...(edge.trace ? { trace: edge.trace } : {}) } } : {}) });
      return changed.ok ? { ok: true, op: "bot", bot: botView(sql, readSession(sql, bot.id)!), made: false } : changed;
    }
    case "delete": {
      const s = readSession(sql, w.bot);
      if (!s || !isSelf(s) || !seesSession(sql, p, s)) return noBot();
      if (!isMember(p) || !ownsSession(p, s)) return ownerOnly("Only the bot's owner ends it.");
      return mutation(tx, p, "thread.done", { sid: s.id }) ?? { ok: true, op: "deleted" };
    }
    case "conversation": {
      const bot = writable(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      const found = conversationWith(sql, bot, w.key);
      const { s } = conversationOf(tx, bot, w.key);
      return { ok: true, op: "conversation", conversation: conversationView(sql, bot, s), made: found === null };
    }
    case "message": {
      const bot = writable(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      const end = feedEnd(sql, bot);
      const messageId = crockfordId("tn", 12);
      const found = conversationWith(sql, bot, w.key);
      // One made here is owed its first message with it. To one there was, the edge sends it, and hears if it is full.
      const { s } = conversationOf(tx, bot, w.key, found ? {} : { firstInput: w.text, turnId: messageId, as: p, ...(edge.trace ? { trace: edge.trace } : {}) });
      return { ok: true, op: "message", conversation: w.key, sessionId: s.id, messageId, cursor: end, owed: found === null };
    }
    case "answer": {
      const bot = writable(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      const need = readNeed(sql, w.need);
      const s = need && readSession(sql, need.session_id);
      if (!s || chainOf(sql, s).at(-1)!.id !== bot.id) return refusal("not_found", 404, "No such need.");
      const out = runMutation(tx, p, "need.answer", { needId: w.need, ...(w.option !== undefined ? { option: w.option } : {}), ...(w.text !== undefined ? { text: w.text } : {}) });
      if (!out.ok) return refusedAs(out);
      const turnId = (out.value as { turnId?: string } | undefined)?.turnId;
      return { ok: true, op: "answer", state: readNeed(sql, w.need)!.state as NeedState, ...(turnId ? { turnId } : {}) };
    }
    case "doc": {
      const bot = botFor(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      if (!isMember(p) || !ownsSession(p, bot)) return ownerOnly("Only the bot's owner writes in its Doc.");
      return saveDoc(tx, p, bot, w.baseRev, w.text) ?? { ok: true, op: "doc", rev: docOf(sql, bot).rev };
    }
    case "tell": {
      const bot = writable(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      // As its log last said. What passes this and finds the inbox full is owed, and lands when there is room.
      if ((summaryOf(bot).inbox ?? []).length >= INBOX_MAX_WAITING) return refusal("inbox_full", 429, `The bot has ${INBOX_MAX_WAITING} messages waiting. Try again when it has read some.`);
      const turnId = crockfordId("tn", 12);
      tx.accept(bot.id, { id: turnId, kind: "turn", body: { input: `${TOLD}\n\n${w.text}`, ifBusy: "queue" }, cause: "platform:told", ...(edge.trace ? { trace: edge.trace } : {}) });
      return { ok: true, op: "told", turnId };
    }
  }
}

/** The first line of what `tell` brings, so the bot knows whose word it is. */
const TOLD = "Told by the product you are part of, not by a person: no reply is owed. Someone hears of it only if you decide they should.";

function create(tx: Tx, p: Principal, w: Extract<BotWrite, { op: "create" }>, edge: WriteEdge): Reply<BotWritten> {
  const { sql } = tx;
  if (!isMember(p)) return refusal("forbidden", 403, "A bot is made by a person or their API key.", { reason: "members_only" });
  const made = createSession(sql, tx.now, p, { ...w.body, id: edge.id, ...(edge.person ? { person: edge.person } : {}), ...(edge.trace ? { trace: edge.trace } : {}) }, "", edge.machine, edge.surfaces);
  if (!made.ok) return made;
  const bot = readSession(sql, made.session.id)!;
  const refused = mutation(tx, p, "thread.bot", { sid: bot.id, bot: true }) ?? (w.doc ? saveDoc(tx, p, bot, docOf(sql, bot).rev, w.doc) : null);
  if (refused) return refused;
  return { ok: true, op: "bot", bot: botView(sql, readSession(sql, bot.id)!), made: true };
}

/** `{from}`: the session is a bot from here on. One that was ended is opened again. */
function adopt(tx: Tx, p: Principal, id: string): Reply<BotWritten> {
  const { sql } = tx;
  const s = readSession(sql, id);
  if (!s || s.role !== null || !seesSession(sql, p, s)) return refusal("not_found", 404, "No such session.");
  if (!isMember(p) || !ownsSession(p, s)) return ownerOnly("Only the session's owner makes it a bot.");
  if (isConversation(sql, s)) return refusal("refused", 409, "This is a conversation of a bot.", { reason: "is_conversation" });
  if (s.parent_session !== null) return refusal("refused", 409, "Only a top-level session becomes a bot.", { reason: "not_top" });
  if (s.slack_thread_key !== null) return refusal("refused", 409, "A session that lives in a Slack thread does not become a bot here.", { reason: "slack_thread" });
  const made = s.bot !== 1;
  const refused = (s.done_at === null ? null : mutation(tx, p, "thread.reopen", { sid: id })) ?? (made ? mutation(tx, p, "thread.bot", { sid: id, bot: true }) : null);
  if (refused) return refused;
  // One that was a bot when it was ended has its owner's conversation back.
  if (!made) becomeBot(tx, readSession(sql, id)!);
  return { ok: true, op: "bot", bot: botView(sql, readSession(sql, id)!), made };
}

const saveDoc = (tx: Tx, p: Principal, bot: SessionRec, baseRev: number, text: string): Refusal | null => mutation(tx, p, "doc.save", { sid: bot.id, baseRev, text });

/** A mutation's refusal, or null when it applied. */
function mutation(tx: Tx, p: Principal, name: string, args: object): Refusal | null {
  const out = runMutation(tx, p, name, args);
  return out.ok ? null : refusedAs(out);
}

const WORDS: Record<string, string> = {
  conflict: "The Doc has changed since baseRev.",
  not_open: "The need is not open any more.",
  owner_gone: "The bot's owner has left the organization.",
  is_conversation: "This is a conversation of a bot.",
};

/** A mutation's refusal in this API's terms: a bad argument is named by its `field`. */
function refusedAs(out: { ok: false; code: string; reason?: string; [extra: string]: unknown }): Refusal {
  const { reason, message, ...rest } = out;
  const words = (message as string | undefined) ?? WORDS[reason ?? ""];
  const named = out.code === "invalid_request" ? { field: reason ?? "" } : reason && reason !== out.code ? { reason } : {};
  return { ...rest, ...named, ok: false, ...(words || out.code === "invalid_request" ? { message: words ?? `${reason} is not valid.` } : {}) };
}
