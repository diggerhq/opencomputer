// Bots as the API has them (design 028 7): Org's half of `http/api/bot-routes.ts`. Pure functions over `Sql`; a
// refusal is a value.
//
// Invariants:
// - a bot here is a self (conversations.ts `isSelf`) the caller sees; anything else is `not_found`. One that was ended
//   is read as before, with what it had, and every write but its ending and its opening again is refused (`bot_ended`);
// - seeing a bot is not seeing each session beneath it: every read asks for each (`seesSession`, or its SQL);
// - a published bot's own thread is its owner's to read, and whom it is for reach the conversations they have with it and
//   nothing else of it (`partyTo`, `talkTo`; design 031 2). The key a client chose is kept as its member's
//   (conversations.ts `storedKey`), and they are given it back as they wrote it;
// - a write runs in one transaction with the answer kept for its `Idempotency-Key`, and only an answer that did
//   something is kept: a refusal that would pass later, as a full inbox does, is tried again. A message's is given
//   again only while its caller may still send it;
// - it is the same write as the app's: the mutations and `sessions.ts` do the work, and nothing is decided twice.

import type { Bot, BotCard, BotDoc, BotEvent, BotNeed, BotUse, Conversation, NeedState } from "../../api-objects/bot.js";
import { CLOSED_WORDS, isNobody, NOBODY, type Closed, type Principal } from "../../auth/principal.js";
import { cursor } from "../../durable/cursor.js";
import { idem } from "../../durable/idempotency.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import { crockfordId } from "../../ids/crockford.js";
import { isId, isMemberId } from "../../ids/session-ids.js";
import { INBOX_MAX_WAITING } from "../session-log/contract.js";
import type { BotGrant } from "../computer/contract.js";
import { cardOf, changeAudience, listed } from "./bot-grants.js";
import { admitted, audienceOfBot, closedOf, isPublished, mayTalk, mayTalkSql, publishedAs, stateOf } from "./bot-state.js";
import { feedEnd, feedOf, needOf, type FeedPage, type Sees } from "./bot-feed.js";
import { observedSince, usesOf } from "./bot-uses.js";
import type { BotEventsQuery, BotAppAct, BotAppAt, BotWrite, BotWritten, CreateSession, SlackMessage, TakenFromSlack } from "./contract.js";
import { becomeBot, conversationFree, conversationId, conversationOf, conversationsOf, isSelf, keyFor, personOf, slackConversation, slackKey, storedKey, writersOf } from "./conversations.js";
import { idemKey } from "./feed.js";
import { iso, isoOrNull } from "./iso.js";
import { IDEM_TTL_MS, MESSAGE_TEXT_MAX } from "./limits.js";
import { docOf } from "./mutations/doc.js";
import { runMutation } from "./mutations/run.js";
import { deleteThread, makeBot } from "./mutations/thread.js";
import { hearing, needsFor, readNeed } from "./needs.js";
import { parse } from "./parse-json.js";
import { descendantsOf, isConversation, nameOfMember, readSession, topOf, type SessionRec } from "./records.js";
import { createSession, NOT_DELETED, patchSession, refusal } from "./sessions.js";
import { emptySummary, statusOf, summaryOf } from "./summary.js";
import type { SurfaceSpec } from "../../ids/surface-ids.js";
import { transact, type Tx } from "./tx.js";
import { isMember, memberSees, ownsSession, seesSession, seesSql, writesSession } from "./who-may.js";

// ------------------------------------------------------------------ what a caller may reach

export const noBot = (): Refusal => refusal("not_found", 404, "No such bot.");
const noConversation = (): Refusal => refusal("not_found", 404, "No such conversation.");
export const ownerOnly = (message: string): Refusal => refusal("forbidden", 403, message, { reason: "owner_only" });
export const NOBODYS_KEY = "This API key does not say who made it. Use a key the bot's owner made.";
/** For what says or changes what a bot can use: `message`, unless it is the owner; a published bot's, with a key that says it is theirs. */
const notItsOwner = (p: Principal, bot: SessionRec, message: string): Refusal | null => (isNobody(p) && isPublished(bot) ? ownerOnly(NOBODYS_KEY) : ownsSession(p, bot) ? null : ownerOnly(message));
export const isRefusal = (v: object): v is Refusal => "ok" in v && v.ok === false;

/** A session's id is its client's to choose, and one has the id the conversation would have: it is not touched. */
const taken = (): Refusal => refusal("refused", 409, "Another session has the id this conversation would have. Use another key.", { reason: "conversation_taken" });

/** The bot of this id, for a reader: an ended one too. */
export function botFor(sql: Sql, p: Principal, id: string): SessionRec | Refusal {
  const s = readSession(sql, id);
  if (!s || !isSelf(s)) return noBot();
  return seesSession(sql, p, s) ? s : isNobody(p) && s.owner === NOBODY ? ownerOnly(NOBODYS_KEY) : noBot();
}

/** The bot of this id, for one who has to do with it: who reads it, or a member who may talk to a published one or has. */
function partyTo(sql: Sql, p: Principal, id: string): SessionRec | Refusal {
  const s = readSession(sql, id);
  if (!s || !isSelf(s)) return noBot();
  if (seesSession(sql, p, s) || (isPublished(s) && isMember(p) && (mayTalk(s, p.subject) || talked(sql, p, s)))) return s;
  return noBot();
}

/** Whether a member has a conversation with `bot`. */
function talked(sql: Sql, p: Principal, bot: SessionRec): boolean {
  const sees = memberSees(p);
  return sql.exec(`SELECT 1 FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL AND ${sees.sql} LIMIT 1`, bot.id, ...sees.args).length > 0;
}

const closedFor = (closed: Closed): Refusal => refusal("refused", 409, CLOSED_WORDS[closed], { reason: closed });

const isOpenToAll = (s: SessionRec | null): boolean => s !== null && isSelf(s) && s.opened_at !== null && audienceOfBot(s) === "org";
const withoutPerson = (): Refusal => refusal("forbidden", 403, "This API key has no person on record, and a published bot talks to people. Make a new key.", { reason: "key_without_person" });

/** `bot` as one that is written to: who may is asked before this. */
export const unlessEnded = (bot: SessionRec): SessionRec | Refusal =>
  bot.done_at === null ? bot : refusal("refused", 409, isPublished(bot) ? CLOSED_WORDS.bot_ended : "The bot has ended. POST /bots with its id as from opens it again.", { reason: "bot_ended" });

/** `bot` as one that is sent something: a published one says no for the reason its threads' logs would (bot-state.ts). */
function admits(sql: Sql, bot: SessionRec): SessionRec | Refusal {
  const closed = closedOf(sql, bot);
  return closed ? closedFor(closed) : unlessEnded(bot);
}

/** The bot of this id, for one who writes to it. */
function writable(sql: Sql, p: Principal, id: string): SessionRec | Refusal {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  return writesSession(sql, p, bot) ? admits(sql, bot) : refusal("forbidden", 403, "Only a person who may write to the bot does this.", { reason: "writers_only" });
}

/** The bot of this id, for its owner; `message` is for anyone else. */
function owned(sql: Sql, p: Principal, id: string, message: string): SessionRec | Refusal {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  return ownsSession(p, bot) ? unlessEnded(bot) : ownerOnly(message);
}

/** A published bot, for what its owner alone does with what it can use; an ended one's too, to read it and to take from it. */
export function grantable(sql: Sql, p: Principal, id: string, giving: boolean): SessionRec | Refusal {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  const refused = notItsOwner(p, bot, "Only the bot's owner sees or changes what it can use.");
  if (refused) return refused;
  const published = listed(bot);
  return isRefusal(published) || !giving ? published : unlessEnded(published);
}

/** A published bot that never opened, for its owner to delete; null when `id` is anything else. */
export function unopened(sql: Sql, p: Principal, id: string): SessionRec | null {
  const bot = botFor(sql, p, id);
  return !isRefusal(bot) && isPublished(bot) && bot.opened_at === null && ownsSession(p, bot) ? bot : null;
}

/** It goes with all that is beneath it: nobody has talked to it. What it was given its stores forget first (durable-object.ts). */
export function removeUnopened(tx: Tx, bot: SessionRec): void {
  for (const s of descendantsOf(tx.sql, bot.id).reverse()) deleteThread(tx, s);
  deleteThread(tx, bot);
}

/** A published bot, for its card: its owner, and whoever may talk to it now. It is no history: one taken out keeps what was said, and not this. */
export function carded(sql: Sql, p: Principal, id: string): SessionRec | Refusal {
  const bot = partyTo(sql, p, id);
  if (isRefusal(bot)) return bot;
  return isMember(p) && isPublished(bot) && !mayTalk(bot, p.subject) ? noBot() : listed(bot);
}

/** Whether `p` reads less than all of a published bot's feed: everyone but its owner. */
const readsPart = (p: Principal, bot: SessionRec): boolean => isPublished(bot) && p.kind !== "platform" && !ownsSession(p, bot);

/** The threads in and beneath `bot` whose needs and events `p` reads (needs.ts `hearing`). */
const heardBy = (sql: Sql, p: Principal, bot: SessionRec): SessionRec[] => [bot, ...descendantsOf(sql, bot.id)].filter((s) => seesSession(sql, p, s)).filter(hearing(sql, p));

/** Which events of `bot` `p` reads. What its owner alone is asked and told is nobody else's (needs.ts `needsFor`), also where another could see the bot's own thread. */
function feedSees(sql: Sql, p: Principal, bot: SessionRec): Sees {
  const sees = seesSql(sql, p, () => heardBy(sql, p, bot));
  if (!readsPart(p, bot)) return sees;
  return { ...sees, sql: `(${sees.sql}) AND bot_event.type != 'bot.grants.changed' AND json_extract(bot_event.data, '$.need.proposal') IS NULL`, part: true };
}
const endFor = (sql: Sql, p: Principal, bot: SessionRec): string => feedEnd(sql, bot.id, readsPart(p, bot) ? feedSees(sql, p, bot) : undefined);

export function cardView(sql: Sql, bot: SessionRec, grants: BotGrant[], slack: BotCard["slack"]): BotCard {
  return cardOf(sql, bot, nameOf(bot), firstWords(bot), grants, slack);
}

/** The conversation of `bot` with this key, if there is one. An ended bot's ended with it. */
function conversationWith(sql: Sql, bot: SessionRec, key: string): SessionRec | null {
  const s = readSession(sql, conversationId(bot.id, key));
  return s && s.parent_session === bot.id && (s.done_at === null || bot.done_at !== null) ? s : null;
}

/** The conversation a caller who may write to `bot` writes in: null when there is none yet. */
function writtenIn(sql: Sql, p: Principal, bot: SessionRec, key: string): SessionRec | null | Refusal {
  if (!conversationFree(sql, bot, key)) return taken();
  const s = conversationWith(sql, bot, key);
  return s && !seesSession(sql, p, s) ? noConversation() : s;
}

/** The conversation a caller writes in, by the key they name it with: the bot, the key it is kept by, and its row if there is one. */
function talkTo(sql: Sql, p: Principal, id: string, named: string): { bot: SessionRec; key: string; found: SessionRec | null } | Refusal {
  const party = partyTo(sql, p, id);
  if (isRefusal(party)) return isNobody(p) && isOpenToAll(readSession(sql, id)) ? withoutPerson() : party;
  const speaker = isPublished(party) && isMember(p);
  const key = storedKey(party, p.subject, named);
  // One speaker a conversation: the owner too writes in theirs alone. One in Slack is written to there (`takeFromSlack`).
  if (speaker && personOf(key) !== p.subject) return noConversation();
  const closed = speaker ? closedOf(sql, { subject: party.subject, conversation_key: key, writers: writersOf([p.subject]) }) : null;
  const bot = closed ? closedFor(closed) : speaker ? party : writable(sql, p, id);
  if (isRefusal(bot)) return bot;
  const found = writtenIn(sql, p, bot, key);
  return found && isRefusal(found) ? found : { bot, key, found };
}

// ------------------------------------------------------------------ rows as the API says them

/** A conversation's key as `p` is given it: their client's own as they wrote it. */
const keyTo = <K extends string | null>(p: Principal, key: K): K | string => (key === null ? key : keyFor(p.subject, key));

const needTo = (p: Principal, need: BotNeed): BotNeed => ({ ...need, conversation: keyTo(p, need.conversation) });

const eventTo = (p: Principal, e: BotEvent): BotEvent =>
  ({ ...e, conversation: keyTo(p, e.conversation), ...(e.data.need ? { data: { ...e.data, need: needTo(p, e.data.need as BotNeed) } } : {}) });

export const nameOf = (s: SessionRec): string | null => {
  const summary = summaryOf(s);
  return s.title ?? summary.agentTitle ?? summary.title ?? null;
};
/** The first paragraph of what a bot keeps about itself. */
const firstWords = (s: SessionRec): string | null => s.page_summary?.trim().split(/\n\s*\n/)[0] || null;

export function botView(sql: Sql, p: Principal, s: SessionRec): Bot {
  const summary = summaryOf(s);
  const doc = docView(sql, s);
  return {
    id: s.id,
    name: nameOf(s),
    summary: firstWords(s),
    doc: { rev: doc.rev, at: doc.at },
    settings: summary.settings ?? emptySummary({}, null).settings!,
    state: stateOf(sql, s),
    audience: audienceOfBot(s),
    maker: s.owner,
    publishedFrom: ownsSession(p, s) ? s.published_from : null,
    publishedAs: ownsSession(p, s) ? publishedAs(sql, s) : null,
    metadata: parse<Record<string, string>>(s.metadata, {}),
    cursor: endFor(sql, p, s),
    createdAt: iso(s.created_at),
    lastActiveAt: isoOrNull(s.last_active_at),
    endedAt: isoOrNull(s.done_at),
  };
}

function docView(sql: Sql, s: SessionRec): BotDoc {
  const doc = docOf(sql, s);
  const saved = sql.exec<{ by: string; at: number }>("SELECT by, at FROM doc_rev WHERE track_id = ? AND rev = ?", doc.key, doc.rev)[0];
  return { text: doc.text, rev: doc.rev, by: saved?.by ?? null, at: isoOrNull(saved?.at ?? null) };
}

/** When a conversation was last written in, by either side. */
const LAST_MESSAGE = "(SELECT MAX(at) FROM bot_event WHERE session_id = session.id AND type IN ('message.received', 'message.sent'))";

function conversationView(sql: Sql, p: Principal, bot: SessionRec, s: SessionRec): Conversation {
  const last = sql.exec<{ at: number | null }>(`SELECT ${LAST_MESSAGE} AS at FROM session WHERE id = ?`, s.id)[0]?.at ?? null;
  return {
    key: keyTo(p, s.conversation_key!),
    botId: bot.id,
    sessionId: s.id,
    status: statusOf(summaryOf(s)),
    needs: needsFor(sql, p, s).map((n) => needTo(p, needOf(sql, n))),
    createdAt: iso(s.created_at),
    lastMessageAt: isoOrNull(last),
  };
}

// ------------------------------------------------------------------ reads

export interface PageQuery {
  limit?: number;
  cursor?: string;
}
export interface BotsQuery extends PageQuery {
  /** Ended bots: none (the default), those alone, or all. */
  archived?: boolean | "all";
}

const INVALID_CURSOR = refusal("invalid_cursor", 400, "The cursor is not valid for this list.");

/** One page of sessions, the latest first by `at` (SQL over `session`), then by id. `list`: what its cursor is of. */
function pageOf(sql: Sql, list: string, where: string, args: unknown[], at: string, q: PageQuery): { rows: SessionRec[]; nextCursor: string | null } | Refusal {
  const limit = q.limit ?? 20;
  let after = "";
  if (q.cursor !== undefined) {
    const place = cursor.read("p", q.cursor);
    if (!place || place[0] !== list || typeof place[1] !== "number" || typeof place[2] !== "string") return INVALID_CURSOR;
    after = "WHERE at < ? OR (at = ? AND id < ?)";
    args = [...args, place[1], place[1], place[2]];
  }
  const rows = sql.exec<SessionRec & { at: number }>(`SELECT * FROM (SELECT session.*, ${at} AS at FROM session WHERE ${where}) ${after} ORDER BY at DESC, id DESC LIMIT ?`, ...args, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { rows: page, nextCursor: rows.length > limit && last ? cursor.encode("p", [list, last.at, last.id]) : null };
}

/** `isSelf` as SQL. */
const IS_SELF = ["bot = 1", "parent_session IS NULL", "slack_thread_key IS NULL", "role IS NULL"];

export function listBots(sql: Sql, p: Principal, q: BotsQuery): Reply<{ bots: Bot[]; nextCursor: string | null }> {
  const archived = q.archived ?? false;
  const where = [...IS_SELF];
  if (archived !== "all") where.push(`done_at IS ${archived ? "NOT NULL" : "NULL"}`);
  const sees = seesSql(sql, p, () => sql.exec<SessionRec>(`SELECT * FROM session WHERE ${where.join(" AND ")}`));
  const page = pageOf(sql, `bots:${archived}`, [...where, sees.sql].join(" AND "), sees.args, "COALESCE(last_active_at, created_at)", q);
  return isRefusal(page) ? page : { ok: true, bots: page.rows.map((s) => botView(sql, p, s)), nextCursor: page.nextCursor };
}

/**
 * One page of the published bots that take messages now, the caller's among those they are from, for their cards: to a
 * member those they may talk to, to an agent those it sees. By when each was made, which a card says: when a bot was
 * last at work it does not, and the order and the cursor would.
 */
export function listCarded(sql: Sql, p: Principal, q: PageQuery): { rows: SessionRec[]; nextCursor: string | null } | Refusal {
  const where = [...IS_SELF, "bot_audience IS NOT NULL", "opened_at IS NOT NULL", "done_at IS NULL", "owner NOT IN (SELECT member FROM departed)"];
  const theirs = isMember(p) ? mayTalkSql(p.subject) : seesSql(sql, p, () => sql.exec<SessionRec>(`SELECT * FROM session WHERE ${where.join(" AND ")}`));
  return pageOf(sql, "cards", [...where, theirs.sql].join(" AND "), theirs.args, "created_at", q);
}

export function getBot(sql: Sql, p: Principal, id: string): Reply<{ bot: Bot }> {
  const bot = botFor(sql, p, id);
  return isRefusal(bot) ? bot : { ok: true, bot: botView(sql, p, bot) };
}

export function readFeed(sql: Sql, p: Principal, id: string, q: BotEventsQuery): Extract<FeedPage, { ok: true }> | Refusal {
  const bot = partyTo(sql, p, id);
  if (isRefusal(bot)) return bot;
  // Seeing the bot is not seeing all beneath it: work there may be its owner's alone, and access is as it is now.
  const named = q.conversation === undefined ? q : { ...q, conversation: storedKey(bot, p.subject, q.conversation) };
  const page = feedOf(sql, bot.id, named, feedSees(sql, p, bot));
  if (page.ok) return { ...page, events: page.events.map((e) => eventTo(p, e)) };
  return { ...page, message: page.code === "reset" ? "The cursor is not of this bot's feed. Read on from the one here, or from the start." : `${page.field} is not valid.` };
}

export function listConversations(sql: Sql, p: Principal, id: string, q: PageQuery): Reply<{ conversations: Conversation[]; nextCursor: string | null }> {
  const bot = partyTo(sql, p, id);
  if (isRefusal(bot)) return bot;
  const where = ["parent_session = ?", "conversation_key IS NOT NULL"];
  if (bot.done_at === null) where.push("done_at IS NULL");
  const sees = seesSql(sql, p, () => conversationsOf(sql, bot));
  // One nobody has written in comes after every one somebody has.
  const page = pageOf(sql, `conversations:${bot.id}`, [...where, sees.sql].join(" AND "), [bot.id, ...sees.args], `COALESCE(${LAST_MESSAGE}, created_at - 1000000000000000)`, q);
  return isRefusal(page) ? page : { ok: true, conversations: page.rows.map((s) => conversationView(sql, p, bot, s)), nextCursor: page.nextCursor };
}

export function getConversation(sql: Sql, p: Principal, id: string, key: string): Reply<{ conversation: Conversation }> {
  const bot = partyTo(sql, p, id);
  if (isRefusal(bot)) return bot;
  const s = conversationWith(sql, bot, storedKey(bot, p.subject, key));
  return s && seesSession(sql, p, s) ? { ok: true, conversation: conversationView(sql, p, bot, s) } : noConversation();
}

export function listNeeds(sql: Sql, p: Principal, id: string, conversation?: string): Reply<{ needs: BotNeed[] }> {
  const bot = partyTo(sql, p, id);
  if (isRefusal(bot)) return bot;
  const key = conversation === undefined ? undefined : storedKey(bot, p.subject, conversation);
  const needs = heardBy(sql, p, bot)
    .filter((s) => s.done_at === null || bot.done_at !== null)
    .flatMap((s) => needsFor(sql, p, s).map((n) => ({ at: n.created_at, need: needOf(sql, n) })))
    .filter(({ need }) => key === undefined || need.conversation === key)
    .sort((a, b) => a.at - b.at || (a.need.id < b.need.id ? -1 : 1));
  return { ok: true, needs: needs.map(({ need }) => needTo(p, need)) };
}

export function getDoc(sql: Sql, p: Principal, id: string): Reply<{ doc: BotDoc }> {
  const bot = botFor(sql, p, id);
  return isRefusal(bot) ? bot : { ok: true, doc: docView(sql, bot) };
}

/** Its owner's alone: what it used says which accounts and repositories they have. */
export function listUses(sql: Sql, p: Principal, id: string, q: PageQuery): Reply<{ uses: BotUse[]; nextCursor: string | null; observedSince: string }> {
  const bot = botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  const refused = notItsOwner(p, bot, "Only the bot's owner sees what it has used.");
  if (refused) return refused;
  const page = usesOf(sql, bot.id, q);
  return page ? { ok: true, ...page, observedSince: observedSince(sql, bot) } : INVALID_CURSOR;
}

const OWN_APP: Record<BotAppAt, { add: string; remove: string; none: string }> = {
  slack: { add: "Only the bot's owner puts it in Slack.", remove: "Only the bot's owner or an organization admin takes it out of Slack.", none: "Only a published bot has a Slack app of its own." },
  github: { add: "Only the bot's owner gives it a GitHub App.", remove: "Only the bot's owner or an organization admin removes its GitHub App.", none: "Only a published bot has a GitHub App of its own." },
};

/** The bot of this id, for one who asks about its own app in Slack or on GitHub, or changes it. */
export function forOwnApp(sql: Sql, p: Principal, id: string, at: BotAppAt, act: BotAppAct): Reply<{ name: string; adds: boolean; machine: string }> {
  // Someone has to be able to take an app away when the bot's owner is gone: an admin, of any published bot, also one they may not talk to. Until it is open nobody but its owner knows of it.
  const admin = isMember(p) && p.admin && act !== "add";
  const found = readSession(sql, id);
  const bot = admin && found && isSelf(found) && isPublished(found) && found.opened_at !== null ? found : botFor(sql, p, id);
  if (isRefusal(bot)) return bot;
  const owner = ownsSession(p, bot);
  if (act !== "read" && !owner && !admin) return ownerOnly(OWN_APP[at][act]);
  if (!isPublished(bot)) return refusal("refused", 409, OWN_APP[at].none, { reason: "not_published" });
  // Taking the app away is asked of one that ended or is suspended too.
  const open = admits(sql, bot);
  if (act === "add" && isRefusal(open)) return open;
  return { ok: true, name: botView(sql, p, bot).name ?? "Bot", adds: owner && !isRefusal(open), machine: bot.machine! };
}

/**
 * A message to a published bot from a thread in Slack or a direct message there (design 031 6.2): whether this member may
 * talk to the bot is asked of each, and one that is refused changes nothing. The same message again, by its `id`, is
 * taken once; another one under that `id` is refused here, since its log would drop it and its author would be left a
 * speaker who said nothing. `hash`: of who wrote what, and where. Someone Slack knows and we do not is no member,
 * whatever the audience.
 */
export function takeFromSlack(sql: Sql, now: number, p: Principal, m: SlackMessage, hash: string): Reply<TakenFromSlack> {
  for (const field of ["team", "channel", "thread"] as const)
    if (!(field === "thread" && m.thread === null) && !/^[A-Za-z0-9.]+$/.test(m[field] ?? "")) return refusal("invalid_request", 400, `${field} is not Slack's.`, { field });
  // A channel's conversation is a thread there already, and answers in it.
  if (m.root !== undefined && (m.thread !== null || !/^\d+\.\d+$/.test(m.root))) return refusal("invalid_request", 400, "root is the ts of a message, in a direct message only.", { field: "root" });
  if (!isId("tn", m.id)) return refusal("invalid_request", 400, "id must be tn_ and 12 lowercase Crockford base32 characters.", { field: "id" });
  if (typeof m.text !== "string" || !m.text.trim() || m.text.length > MESSAGE_TEXT_MAX) return refusal("invalid_request", 400, `text is 1 to ${MESSAGE_TEXT_MAX} characters.`, { field: "text" });
  const bot = readSession(sql, m.bot);
  if (!bot || !isSelf(bot) || !isPublished(bot)) return noBot();
  const open = admits(sql, bot);
  if (isRefusal(open)) return open;
  if (p.kind !== "member" || !isMemberId(p.subject) || !admitted(sql, bot, p.subject)) return closedFor("not_in_audience");
  if (!conversationFree(sql, bot, slackKey(m))) return taken();
  const stored = `slack-message:${bot.id}:${m.id}`;
  const before = idem.get(sql, stored, hash);
  const readBy = { bot: nameOf(bot), owner: bot.owner, name: bot.owner_name ?? nameOfMember(sql, bot.owner) };
  if (before) return "conflict" in before ? refusal("idempotency_conflict", 409, "This id was used for another message.") : { ok: true, sessionId: before.result as string, made: false, readBy };
  // Who wrote it, as Slack knows them: the status and the streamed answer in the thread are shown to them.
  const person = p.via === "slack" ? /^slack:[^:]+:([A-Z0-9]+)$/.exec(p.credential.id)?.[1] : undefined;
  const asked = { ...(m.root === undefined ? {} : { root: m.root }), ...(person ? { person } : {}) };
  return transact(sql, now, (tx) => {
    const at = slackConversation(tx, bot, m, p.subject, { firstInput: m.text, turnId: m.id, as: p, asked, ...(m.trace ? { trace: m.trace } : {}) });
    if (!at) return noConversation();
    idem.put(sql, stored, hash, at.s.id, IDEM_TTL_MS);
    return { ok: true, sessionId: at.s.id, made: at.made, readBy };
  });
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
  /** For a bot that is to be for everyone: whether it can use a connection. */
  connected?: boolean;
}

/** Publishing is several (publish.ts). */
export type OneWrite = Exclude<BotWrite, { op: "publish" }>;

const storedAs = (p: Principal, key: string | undefined): string | null => (key === undefined ? null : idemKey(p, `bots:${key}`));

/** What a write under this `Idempotency-Key` was answered, or that the key was another request's; null to go on. */
export function answered(sql: Sql, p: Principal, w: OneWrite, key: string | undefined, hash: string): Reply<BotWritten & { replayed: boolean }> | null {
  const stored = storedAs(p, key);
  const first = stored === null ? null : idem.get(sql, stored, hash);
  if (!first) return null;
  if ("conflict" in first) return refusal("idempotency_conflict", 409, "This Idempotency-Key was used for another request.");
  // The edge sends a message on again, which may be the first time its log takes it: only where it may be sent now.
  if (w.op === "message") {
    const at = talkTo(sql, p, w.bot, w.key);
    if (isRefusal(at)) return at;
  }
  return { ...(first.result as { ok: true } & BotWritten), replayed: true };
}

/** One write, whole or not at all. `hash` is the request's; `key` its `Idempotency-Key`. */
export function write(sql: Sql, now: number, p: Principal, w: OneWrite, key: string | undefined, hash: string, edge: WriteEdge): Reply<BotWritten & { replayed: boolean }> {
  const before = answered(sql, p, w, key, hash);
  if (before) return before;
  const stored = storedAs(p, key);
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

function run(tx: Tx, p: Principal, w: OneWrite, edge: WriteEdge): Reply<BotWritten> {
  const { sql } = tx;
  switch (w.op) {
    case "create":
      return create(tx, p, w, edge);
    case "from":
      return adopt(tx, p, w.from);
    case "update": {
      const bot = owned(sql, p, w.bot, "Only the bot's owner changes it.");
      if (isRefusal(bot)) return bot;
      const { settings, audience, ...rest } = w.patch;
      const refused = audience === undefined ? null : changeAudience(tx, bot, audience, edge.connected === true);
      if (refused) return refused;
      const changed = patchSession(sql, tx.now, p, bot.id, { ...rest, ...(settings ? { settings: { id: crockfordId("ie"), body: settings, ...(edge.trace ? { trace: edge.trace } : {}) } } : {}) });
      return changed.ok ? { ok: true, op: "bot", bot: botView(sql, p, readSession(sql, bot.id)!), made: false } : changed;
    }
    case "delete": {
      const bot = botFor(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      if (!ownsSession(p, bot)) return ownerOnly("Only the bot's owner ends it.");
      if (isPublished(bot) && bot.opened_at === null) return removeUnopened(tx, bot), { ok: true, op: "deleted" };
      if (isPublished(bot)) return refusal("refused", 409, NOT_DELETED, { reason: "published" });
      return (bot.done_at === null ? mutation(tx, p, "thread.done", { sid: bot.id }) : null) ?? { ok: true, op: "deleted" };
    }
    case "conversation": {
      const at = talkTo(sql, p, w.bot, w.key);
      if (isRefusal(at)) return at;
      const { bot, key, found } = at;
      const { s } = conversationOf(tx, bot, key);
      return { ok: true, op: "conversation", conversation: conversationView(sql, p, bot, s), made: found === null };
    }
    case "message": {
      const at = talkTo(sql, p, w.bot, w.key);
      if (isRefusal(at)) return at;
      const { bot, key, found } = at;
      const end = endFor(sql, p, bot);
      const messageId = crockfordId("tn", 12);
      // One made here is owed its first message with it. To one there was, the edge sends it, and hears if it is full.
      const { s } = conversationOf(tx, bot, key, found ? {} : { firstInput: w.text, turnId: messageId, as: p, ...(edge.trace ? { trace: edge.trace } : {}) });
      return { ok: true, op: "message", conversation: w.key, sessionId: s.id, messageId, cursor: end, owed: found === null };
    }
    case "answer": {
      const party = partyTo(sql, p, w.bot);
      // Whose a published bot's needs are to answer, the mutation asks of each.
      const bot = isRefusal(party) || isPublished(party) ? party : writable(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      const need = readNeed(sql, w.need);
      const s = need && readSession(sql, need.session_id);
      if (!need || !s || topOf(sql, s).id !== bot.id || !seesSession(sql, p, s)) return refusal("not_found", 404, "No such need.");
      // Asked here, since the app's late words on a need of the platform's go on as a message, and an API's answer does not.
      if (need.state !== "open") return refusal("refused", 409, WORDS.not_open!, { reason: "not_open", state: need.state });
      const out = runMutation(tx, p, "need.answer", { needId: w.need, ...(w.option !== undefined ? { option: w.option } : {}), ...(w.text !== undefined ? { text: w.text } : {}) });
      if (!out.ok) return refusedAs(out);
      const turnId = (out.value as { turnId?: string } | undefined)?.turnId;
      return { ok: true, op: "answer", state: readNeed(sql, w.need)!.state as NeedState, ...(turnId ? { turnId } : {}) };
    }
    case "doc": {
      const bot = owned(sql, p, w.bot, "Only the bot's owner writes in its Doc.");
      if (isRefusal(bot)) return bot;
      return saveDoc(tx, p, bot, w.baseRev, w.text) ?? { ok: true, op: "doc", rev: docOf(sql, bot).rev };
    }
    case "tell": {
      const bot = writable(sql, p, w.bot);
      if (isRefusal(bot)) return bot;
      // As its log last said. What passes this and finds the inbox full is owed for a day, and lands when there is room.
      if ((summaryOf(bot).inbox ?? []).filter((e) => e.error === null).length >= INBOX_MAX_WAITING) return refusal("inbox_full", 429, `The bot has ${INBOX_MAX_WAITING} messages waiting. Try again when it has read some.`);
      const turnId = crockfordId("tn", 12);
      tx.accept(bot.id, { id: turnId, kind: "turn", body: { input: `${TOLD}\n\n${w.text}`, ifBusy: "queue" }, cause: "platform:told", apart: true, ...(edge.trace ? { trace: edge.trace } : {}) });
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
  // Not as an op: it was never a thread that an Undo could bring back.
  const bound = makeBot(tx, p, { sid: bot.id, bot: true }, true);
  const refused = (bound.ok ? null : refusedAs(bound)) ?? (w.doc ? saveDoc(tx, p, bot, docOf(sql, bot).rev, w.doc) : null);
  if (refused) return refused;
  return { ok: true, op: "bot", bot: botView(sql, p, readSession(sql, bot.id)!), made: true };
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
  return { ok: true, op: "bot", bot: botView(sql, p, readSession(sql, id)!), made };
}

export const saveDoc = (tx: Tx, p: Principal, bot: SessionRec, baseRev: number, text: string): Refusal | null => mutation(tx, p, "doc.save", { sid: bot.id, baseRev, text });

/** A mutation's refusal, or null when it applied. */
function mutation(tx: Tx, p: Principal, name: string, args: object): Refusal | null {
  const out = runMutation(tx, p, name, args);
  return out.ok ? null : refusedAs(out);
}

const WORDS: Record<string, string> = {
  conflict: "The Doc has changed since baseRev.",
  not_open: "The need is not open any more.",
  stale: "Who can talk to the bot changed after it asked. Nothing was added.",
  press_a_choice: "What a bot can use is answered by a choice, not in words.",
  needs_value: "A secret is given with its value: put it on the list of what the bot can use.",
  owner_only: "The bot's owner answers this, signed in.",
  owner_cannot_give: "Only an organization admin can let a bot for everyone use a connection.",
  too_many_changes: "The change is too large to keep who wrote each line. Save it in smaller parts.",
  ...CLOSED_WORDS,
  owner_gone: "The bot's owner has left the organization.",
  is_conversation: "This is a conversation of a bot.",
  conversation_taken: "Another session has the id its owner's conversation with it would have.",
};

/** A mutation's refusal in this API's terms: a bad argument is named by its `field`. */
function refusedAs(out: { ok: false; code: string; reason?: string; [extra: string]: unknown }): Refusal {
  const { reason, message, ...rest } = out;
  const words = (message as string | undefined) ?? WORDS[reason ?? ""];
  const named = out.code === "invalid_request" ? { field: reason ?? "" } : reason && reason !== out.code ? { reason } : {};
  return { ...rest, ...named, ok: false, ...(words || out.code === "invalid_request" ? { message: words ?? `${reason} is not valid.` } : {}) };
}
