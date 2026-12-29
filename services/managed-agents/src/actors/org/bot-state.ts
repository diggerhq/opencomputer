// What a bot is to others (design 031 1, 2): private, or published; and whether it takes a message now.
//
// Invariants:
// - a private bot is its owner's alone, and so is each of its conversations: nothing shares one, and a thread that was
//   shared and becomes a bot stops being shared (`madePrivate`);
// - a published bot is made published (`NewSession.published`) and stays it: no write changes `bot_audience`;
// - `subject` is whom a thread acts as: null for its owner, `bot:<id>` for a published bot and everything beneath it.
//   It is written once, when the thread is made (tx.ts `addSession`), from the thread it is made beneath;
// - whether a published bot takes a message is one question, asked of a thread's subject (`closedOf`): its log asks it
//   as part of its access (access.ts, session-log), and what answers a caller before the log does asks the same.

import type { BotAudience, BotState } from "../../api-objects/bot.js";
import type { Closed } from "../../auth/principal.js";
import type { Subject } from "../../auth/subject.js";
import type { Sql } from "../../durable/sql.js";
import { isSelf } from "./conversations.js";
import { parse } from "./parse-json.js";
import { chainOf, descendantsOf, readSession, type SessionRec } from "./records.js";
import { ownerLeft } from "./schedule-rows.js";
import { summaryOf, working } from "./summary.js";
import type { Tx } from "./tx.js";

export const isPublished = (s: Pick<SessionRec, "bot_audience">): boolean => s.bot_audience !== null;

export const audienceOfBot = (s: SessionRec): BotAudience | null => parse<BotAudience | null>(s.bot_audience, null);

export const stateOf = (sql: Sql, s: SessionRec): BotState => (!isPublished(s) ? "private" : ownerLeft(sql, s.id) ? "suspended" : "published");

/** The bot published from this one, the latest if there are more. */
export const publishedAs = (sql: Sql, s: SessionRec): string | null =>
  sql.exec<{ id: string }>("SELECT id FROM session WHERE published_from = ? ORDER BY created_at DESC, id DESC LIMIT 1", s.id)[0]?.id ?? null;

/** Why nothing is admitted to a thread that acts as a published bot; null where it is, and for every other thread. */
export function closedOf(sql: Sql, s: Pick<SessionRec, "subject">): Closed | null {
  if (s.subject === null) return null;
  const bot = readSession(sql, s.subject.slice("bot:".length));
  if (!bot || bot.done_at !== null) return "bot_ended";
  if (bot.opened_at === null) return "bot_closed";
  return ownerLeft(sql, bot.id) ? "bot_suspended" : null;
}

/** Whom a session acts as, for what decides what it may use: a bot that takes no message may use nothing either. */
export function subjectOf(sql: Sql, sessionId: string): Subject {
  const s = readSession(sql, sessionId);
  if (!s || closedOf(sql, s) !== null) return { kind: "none" };
  return s.subject === null ? { kind: "owner" } : { kind: "bot", bot: s.subject.slice("bot:".length) };
}

/** A published bot that was ended, above `s` or itself: it is not opened again, nor is anything beneath it. */
export const endedForGood = (sql: Sql, s: SessionRec): boolean => chainOf(sql, s).some((up) => isPublished(up) && up.done_at !== null);

/** Whether a member's published bots take a message has changed: every log that acts as one is told, and what is at work stops where they do not. */
export function admissionChanged(tx: Tx, bot: SessionRec): void {
  if (!isPublished(bot)) return;
  // A new version: a log keeps only an access later than the one it holds.
  tx.stamp("session", bot.id);
  for (const s of [bot, ...descendantsOf(tx.sql, bot.id)]) {
    tx.sendAccess(s.id);
    if (closedOf(tx.sql, s) !== null && working(summaryOf(s))) tx.interrupt(s.id);
  }
}

/** The same for each published bot of `member`, who left the organization or is back. */
export function ownerMoved(tx: Tx, member: string): void {
  for (const bot of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE owner = ? AND bot_audience IS NOT NULL", member)) admissionChanged(tx, bot);
}

type Rows = { audience: string; writers: string };
const ownersAlone = (owner: string): Rows => ({ audience: `member:${owner}`, writers: JSON.stringify([`user:${owner}`]) });

/**
 * A bot that is shared, and what is to be written for it to be its owner's alone: itself, its conversations, and the
 * threads beneath it that are shared because it was. One shared otherwise was shared by itself, and stays so.
 */
export function madePrivate(sql: Sql, bot: SessionRec): { s: SessionRec; rows: Rows }[] {
  const rows = ownersAlone(bot.owner);
  const has = (s: SessionRec, r: Rows) => s.audience === r.audience && s.writers === r.writers;
  if (!isSelf(bot) || isPublished(bot) || has(bot, rows)) return [];
  const beneath = descendantsOf(sql, bot.id).filter((s) => s.owner === bot.owner && (has(s, bot) || (s.parent_session === bot.id && s.conversation_key !== null)));
  return [bot, ...beneath].filter((s) => !has(s, rows)).map((s) => ({ s, rows }));
}
