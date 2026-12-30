// Who may see and change what (spec 19.2, 34.3).

import { byOf, isNobody, type Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { readSession, type SessionRec } from "./records.js";
import type { Sees } from "./bot-feed.js";
import { closedOf } from "./bot-state.js";
import { holderOf, ofSpeaker, selfOf } from "./conversations.js";
import { sharedWith } from "./audience.js";
import { parse } from "./parse-json.js";

/**
 * Whether `p` reads Work proper: tracks, their places, the Doc, results, proposals, ops (spec 34.3).
 * A member always; a key only with `work:read`. Reading sessions is not Work: it needs only
 * `sessions:read`, which the route checks.
 */
export const readsWork = (p: Principal): boolean => p.kind !== "key" || p.scopes.includes("work:read");

/**
 * Whether `p` reads rows of this audience. A key reads as its member does (spec 34.3: "a key is as
 * today"): the sessions of its member's audiences; Work kinds and tracks it reads only by `readsWork`,
 * checked where they are read. An agent has no audience: it reads by `seesSession`.
 */
export function visible(p: Principal, audience: string): boolean {
  if (p.kind === "platform") return true;
  if (p.kind === "agent") return false;
  return p.audiences.includes(audience) || audience === `member:${p.subject}`;
}

/** The audiences `p` reads the feed and occurrences for: those `visible` admits. */
export function audiencesOf(p: Principal): string[] {
  if (p.kind === "agent" || p.kind === "platform") return [];
  const own = `member:${p.subject}`;
  return p.audiences.includes(own) ? p.audiences : [...p.audiences, own];
}

export const isMember = (p: Principal): boolean => p.kind === "member" || p.kind === "key";
export const ownsSession = (p: Principal, s: Pick<SessionRec, "owner">): boolean => isMember(p) && s.owner === p.subject;
/**
 * Whether a thread is this person's to name, to keep and to put its questions away: its owner, but of a published bot's
 * conversation its person, for as long as they may talk to the bot, and never the bot's owner (design 031 2). One of
 * several is nobody's.
 */
export const holdsSession = (sql: Sql, p: Principal, s: SessionRec): boolean =>
  isMember(p) && holderOf(s) === p.subject && !(ofSpeaker(s) && closedOf(sql, s) !== null);
export const isOwnSession = (p: Principal, sessionId: string): boolean => p.kind === "agent" && p.session === sessionId;

/**
 * What an agent may do with a thread (design 026 5.6), the one rule every tool and read uses:
 * `act` on itself and every thread under it; `tell` its parent; a bot's conversation as its bot, but for the bot's
 * other conversations, and `tell` the bot (design 028 5.1); a person's actor may `arrange` every
 * thread of theirs that acts as them (none of a published bot's, design 031 2), which is to read it and to move it by `work.edit`, and nothing that `act` allows;
 * nothing else, which every caller answers as `not_found`.
 */
export function reach(sql: Sql, p: Principal, s: Pick<SessionRec, "id" | "parent_session">): "act" | "tell" | "arrange" | null {
  if (p.kind !== "agent" || !p.session) return null;
  if (p.session === s.id) return "act";
  const bot = botOfConversation(sql, p.session);
  if (bot !== null) return bot === s.id ? "tell" : beneathBot(sql, bot, s) ? "act" : null;
  const seen = new Set([s.id]);
  for (let up = s.parent_session; up !== null && !seen.has(up); ) {
    if (up === p.session) return "act";
    seen.add(up);
    up = sql.exec<{ parent_session: string | null }>("SELECT parent_session FROM session WHERE id = ?", up)[0]?.parent_session ?? null;
  }
  const own = sql.exec<{ parent_session: string | null }>("SELECT parent_session FROM session WHERE id = ?", p.session)[0];
  if (own?.parent_session === s.id) return "tell";
  const theirs = sql.exec("SELECT 1 FROM actor a JOIN session s ON s.owner = a.owner WHERE a.session_id = ? AND s.id = ? AND s.role IS NULL AND s.subject IS NULL", p.session, s.id);
  return theirs.length > 0 ? "arrange" : null;
}

/** The bot whose conversation the session is (design 028 3.3); null for any other. */
function botOfConversation(sql: Sql, sessionId: string): string | null {
  const own = readSession(sql, sessionId);
  return own ? (selfOf(sql, own)?.id ?? null) : null;
}

/** Whether `s` is beneath `bot` and neither a conversation of it nor beneath one: what each of its conversations acts on as the bot does (design 028 5.1). */
function beneathBot(sql: Sql, bot: string, s: Pick<SessionRec, "id" | "parent_session">): boolean {
  let at: { id: string; parent_session: string | null; conversation_key: string | null } | undefined = sql.exec<{ id: string; parent_session: string | null; conversation_key: string | null }>(
    "SELECT id, parent_session, conversation_key FROM session WHERE id = ?",
    s.id,
  )[0];
  for (let hops = 0; at && at.parent_session !== null && hops < 64; hops++) {
    if (at.parent_session === bot) return at.conversation_key === null;
    at = sql.exec<{ id: string; parent_session: string | null; conversation_key: string | null }>("SELECT id, parent_session, conversation_key FROM session WHERE id = ?", at.parent_session)[0];
  }
  return false;
}

/**
 * Whether `p` may see a session at all; a mutation answers `not_found` when not (spec 39). The one
 * rule for reading a session: `getSession`, `patchSession`, the mutations, Org's work reads; the
 * member filter of the lists is its SQL (`memberSees`), and SessionLog's `mayRead` its copy over `Access`. A
 * member, or a member's key (`sessions:read` is the route's), by audience or as a person it is
 * shared with; an agent what it reaches (`reach`).
 */
export function seesSession(sql: Sql, p: Principal, s: SessionRec): boolean {
  // An actor's audience is nobody's, which keeps it out of every list and feed: only its person reads it, by its id.
  if (isNobody(p) && s.subject !== null) return false;
  if (p.kind !== "agent") return visible(p, s.audience) || (isMember(p) && (sharedWith(s).includes(byOf(p)) || (s.role === "actor" && s.owner === p.subject)));
  return reach(sql, p, s) !== null || sentFrom(sql, p.session, s.id) || linkedTo(sql, p.session, s.id);
}

/** `seesSession` for a member or their key, as SQL over the table `as` names. */
export const memberSees = (p: Principal, as = "session"): Sees => ({
  sql: `(${isNobody(p) ? `${as}.subject IS NULL AND ` : ""}(${as}.audience = 'org' OR ${as}.owner = ? OR EXISTS (SELECT 1 FROM json_each(${as}.writers) WHERE value = ?)))`,
  args: [p.subject, byOf(p)],
});

/** Every session: what the platform sees. */
const SEES_ALL: Sees = { sql: "1", args: [] };

/**
 * `seesSession` as SQL, for a read that pages, so that a page is full and says nothing of what it left out. What an
 * agent sees SQL does not say: those it sees `among` the read's own are named.
 */
export function seesSql(sql: Sql, p: Principal, among: () => SessionRec[]): Sees {
  if (p.kind === "platform") return SEES_ALL;
  if (isMember(p)) return memberSees(p);
  const seen = among().filter((s) => seesSession(sql, p, s));
  return { sql: "session.id IN (SELECT value FROM json_each(?))", args: [JSON.stringify(seen.map((s) => s.id))] };
}

/** Whether a message sent elsewhere brought `source` to thread `id` (org/actor.ts), which may then read it. */
const sentFrom = (sql: Sql, id: string | undefined, source: string): boolean =>
  id !== undefined && sql.exec("SELECT 1 FROM sent_from WHERE session_id = ? AND from_session = ?", id, source).length > 0;

/** Whether a person's link in thread `id` leads to `target`, which its agent may then read (org/links.ts). */
const linkedTo = (sql: Sql, id: string | undefined, target: string): boolean =>
  id !== undefined && sql.exec("SELECT 1 FROM link WHERE from_session = ? AND to_session = ? AND grants = 1 LIMIT 1", id, target).length > 0;

/**
 * Whether a person may write to a thread (spec 36.2, as its SessionLog decides it): its owner, or one
 * who sees it and is among its writers. A published bot's conversation is its speakers' to write in, not the bot's
 * owner's (design 031 2), for as long as they may talk to the bot. The platform may; an agent is not asked here.
 */
export const writesSession = (sql: Sql, p: Principal, s: SessionRec): boolean =>
  isWriter(sql, p, s) && !(isMember(p) && s.owner !== p.subject && closedOf(sql, s) !== null);

/** `writesSession` whether or not the bot is closed to them: for a message, which is told why it is refused (`closedOf`). */
export function isWriter(sql: Sql, p: Principal, s: SessionRec): boolean {
  if (p.kind === "platform") return true;
  if (!isMember(p) || !seesSession(sql, p, s)) return false;
  if (s.owner === p.subject && !ofSpeaker(s)) return true;
  const writers = parse<"members" | string[]>(s.writers, "members");
  return writers === "members" || writers.includes(`user:${p.subject}`);
}
