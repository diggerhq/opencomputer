// What a bot is to others (design 031 1, 2): private, or published; and whether it takes a message now.
//
// Invariants:
// - a private bot is its owner's alone, and so is each of its conversations: nothing shares one, and a thread that was
//   shared and becomes a bot stops being shared, with what is beneath it (`madePrivate`);
// - a published bot is made published (`NewSession.published`) and stays it: whom it is for changes (bot-grants.ts
//   `changeAudience`), that it is for someone does not;
// - `subject` is whom a thread acts as: null for its owner, `bot:<id>` for a published bot and everything beneath it.
//   It is written once, when the thread is made (tx.ts `addSession`), from the thread it is made beneath;
// - whether a published bot takes a message is one question, asked of a thread's subject (`closedOf`): its log asks it
//   as part of its access (access.ts, session-log), and what answers a caller before the log does asks the same. A
//   conversation takes one while its person is in the bot's audience and in the organization: one who is not reads what
//   was said and says no more;
// - a conversation of several (conversations.ts `ofSeveral`) is closed only when the bot is: one speaker who may not talk
//   to the bot any more is taken out of it, reads and writes no more there, and it goes on for the others
//   (`speakersLeft`). They are a speaker again when a message of theirs is taken again;
// - an API key whose maker is not on record speaks for nobody: every such key is the same member (`NOBODY`), so what one
//   said to a bot another would read.

import type { BotAudience, BotState } from "../../api-objects/bot.js";
import { NOBODY, type Closed } from "../../auth/principal.js";
import type { Subject } from "../../auth/subject.js";
import type { Sql } from "../../durable/sql.js";
import { isSelf, ofSeveral, ofSpeaker, speakersOf, writersOf, type Spoken } from "./conversations.js";
import { closeNeeds } from "./needs.js";
import { parse } from "./parse-json.js";
import { chainOf, descendantsOf, readSession, type SessionRec } from "./records.js";
import { hasLeft, ownerLeft } from "./schedule-rows.js";
import { adminsOf, setRows } from "./sessions.js";
import { summaryOf, working } from "./summary.js";
import type { Tx } from "./tx.js";

export const isPublished = (s: Pick<SessionRec, "bot_audience">): boolean => s.bot_audience !== null;

export const audienceOfBot = (s: SessionRec): BotAudience | null => parse<BotAudience | null>(s.bot_audience, null);

/** Whether `member` may talk to a published bot: its owner, and whom its audience names once it is open. Until then nobody else knows of it (publish.ts). */
export function mayTalk(bot: SessionRec, member: string): boolean {
  if (member === NOBODY) return false;
  const audience = audienceOfBot(bot);
  return bot.owner === member || (bot.opened_at !== null && (audience === "org" || audience?.people.includes(member) === true));
}

/** `mayTalk` for a read that pages, as SQL over `session`. */
export const mayTalkSql = (member: string): { sql: string; args: unknown[] } =>
  member === NOBODY
    ? { sql: "0", args: [] }
    : {
        sql: `(session.owner = ? OR (session.opened_at IS NOT NULL AND (session.bot_audience = '"org"' OR EXISTS (SELECT 1 FROM json_each(session.bot_audience, '$.people') WHERE value = ?))))`,
        args: [member, member],
      };

export const stateOf = (sql: Sql, s: SessionRec): BotState => (!isPublished(s) ? "private" : ownerLeft(sql, s.id) ? "suspended" : s.opened_at === null ? "publishing" : "published");

/** What a grant to everyone needs an admin for, a bot everyone talks to does too (design 031 3.1): one of whose owner is none. */
export const needsAdmin = (sql: Sql, bot: SessionRec): boolean => audienceOfBot(bot) === "org" && !adminsOf(sql).includes(bot.owner);

/** The bot published from this one, the latest if there are more. One still being published is none yet (publish.ts). */
export const publishedAs = (sql: Sql, s: SessionRec): string | null =>
  sql.exec<{ id: string }>("SELECT id FROM session WHERE published_from = ? AND opened_at IS NOT NULL ORDER BY opened_at DESC, id DESC LIMIT 1", s.id)[0]?.id ?? null;

/** Why nothing is admitted to a thread that acts as a published bot; null where it is, and for every other thread. */
export function closedOf(sql: Sql, s: Spoken): Closed | null {
  if (s.subject === null) return null;
  const bot = readSession(sql, s.subject.slice("bot:".length));
  if (!bot || bot.done_at !== null) return "bot_ended";
  if (bot.opened_at === null) return "bot_closed";
  if (ownerLeft(sql, bot.id)) return "bot_suspended";
  if (!ofSpeaker(s) || ofSeveral(s)) return null;
  const person = speakersOf(s)[0];
  return person !== undefined && admitted(sql, bot, person) ? null : "not_in_audience";
}

/** Whether a message of `member`'s to a published bot is taken, as far as it is about them: asked of each message. */
export const admitted = (sql: Sql, bot: SessionRec, member: string): boolean => mayTalk(bot, member) && !hasLeft(sql, member);

/** Why a published bot takes no message of `member`'s, wherever they say it; null where it does. Without one: of somebody who is no member we know. */
export function closedTo(sql: Sql, id: string, member: string | null): Closed | null {
  const bot = readSession(sql, id);
  if (!bot || !isSelf(bot) || !isPublished(bot)) return "bot_ended";
  return closedOf(sql, bot) ?? (member !== null && admitted(sql, bot, member) ? null : "not_in_audience");
}

/** Whom a session acts as, for what decides what it may use: a bot that takes no message may use nothing either. */
export function subjectOf(sql: Sql, sessionId: string): Subject {
  const s = readSession(sql, sessionId);
  if (!s || closedOf(sql, s) !== null) return { kind: "none" };
  return s.subject === null ? { kind: "owner" } : { kind: "bot", bot: s.subject.slice("bot:".length) };
}

/** The member whose bot a session acts as, on whose plan it may run; null for any other thread, and where the bot takes no message now, as when they left. */
export function ownerOfBot(sql: Sql, sessionId: string): string | null {
  const subject = subjectOf(sql, sessionId);
  return subject.kind === "bot" ? (readSession(sql, subject.bot)?.owner ?? null) : null;
}

/** A published bot that was ended, above `s` or itself: it is not opened again, nor is anything beneath it. */
export const endedForGood = (sql: Sql, s: SessionRec): boolean => chainOf(sql, s).some((up) => isPublished(up) && up.done_at !== null);

/**
 * Whether a published bot takes a message, or whose, has changed: every log that acts as it is told, and what is at work
 * stops where it does not. A conversation whose person is out of the audience asks them nothing any more; one of
 * several goes on without them.
 */
export function admissionChanged(tx: Tx, bot: SessionRec): void {
  if (!isPublished(bot)) return;
  if (bot.done_at !== null) {
    // Its secrets are deleted, and what it was handed for GitHub goes with it. Were it only refused the next token, the last would work for an hour.
    tx.owe({ group: `bot-end:${bot.id}`, key: `bot-end:${bot.id}`, call: "Computer.endBot", body: { sessionId: bot.id } });
    // One that ended does not open again: its own Slack app goes too (design 031 1). Asked until Slack has done it, or will not.
    tx.owe({ group: `bot-app:${bot.id}`, key: `bot-app:${bot.id}`, call: "Slack.dropBotApp", body: { sessionId: bot.id }, schedule: { first: [5_000, 60_000, 60_000, 600_000], every: 3_600_000 } });
    // And its own GitHub App (design 034). What GitHub does not do at once, the Account object asks for again.
    tx.owe({ group: `bot-github:${bot.id}`, key: `bot-github:${bot.id}`, call: "Account.dropBotGitHub", body: { sessionId: bot.id } });
  }
  // A new version: a log keeps only an access later than the one it holds.
  tx.stamp("session", bot.id);
  for (const s of [bot, ...descendantsOf(tx.sql, bot.id)]) threadChanged(tx, bot, s);
}

/** Those of a conversation of several who may not talk to the bot any more are no speakers of it. What it is doing, for whomever, it finishes. */
function speakersLeft(tx: Tx, bot: SessionRec, s: SessionRec): void {
  const speakers = speakersOf(s);
  const still = speakers.filter((m) => admitted(tx.sql, bot, m));
  if (still.length < speakers.length) setRows(tx, s, { audience: s.audience, writers: writersOf(still) });
}

function threadChanged(tx: Tx, bot: SessionRec, s: SessionRec): void {
  if (ofSeveral(s)) speakersLeft(tx, bot, s);
  tx.sendAccess(s.id);
  const closed = closedOf(tx.sql, s);
  if (closed !== null && working(summaryOf(s))) tx.interrupt(s.id);
  if (closed === "not_in_audience") closeNeeds(tx, s.id, "withdrawn", "platform");
}

/** `member` left the organization or is back: the same for each bot they published, and for what they say to others'. */
export function memberMoved(tx: Tx, member: string): void {
  for (const bot of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE owner = ? AND bot_audience IS NOT NULL", member)) admissionChanged(tx, bot);
  for (const s of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE subject IS NOT NULL AND conversation_key IS NOT NULL")) {
    const bot = speakersOf(s).includes(member) ? readSession(tx.sql, s.parent_session!) : null;
    if (!bot) continue;
    tx.stamp("session", s.id);
    threadChanged(tx, bot, s);
  }
}

type Rows = { audience: string; writers: string };
const ownersAlone = (owner: string): Rows => ({ audience: `member:${owner}`, writers: JSON.stringify([`user:${owner}`]) });

/** What is written for a private bot that is shared to be its owner's alone; null where it is, and for a published one. */
export function privateRows(bot: SessionRec): Rows | null {
  const rows = ownersAlone(bot.owner);
  return isPublished(bot) || (bot.audience === rows.audience && bot.writers === rows.writers) ? null : rows;
}

/**
 * The threads a private bot is, to be made its owner's alone: itself, its conversations, and everything beneath it that
 * its owner owns, however each came to be shared. For the moment it becomes a bot: a thread beneath it that its owner
 * shares after that stays shared.
 */
export function madePrivate(sql: Sql, bot: SessionRec): { s: SessionRec; rows: Rows }[] {
  if (!isSelf(bot) || isPublished(bot)) return [];
  return [bot, ...descendantsOf(sql, bot.id)].filter((s) => s.owner === bot.owner).flatMap((s) => {
    const rows = privateRows(s);
    return rows ? [{ s, rows }] : [];
  });
}

/** Armed once by the step that gave bots a state (schema.ts), where there are any. */
export const PRIVATE_DUE = "bots:private";

/**
 * Bots from before design 031, ended ones too, are their owners' alone from here on. Who had each is kept in an op of
 * the bot's, `args.was`, for as long as ops are (limits.ts `RETAIN_MS`): its owner may want to publish to the same people.
 * Undo does not give it back.
 */
export function privateBots(tx: Tx): void {
  // One of a thread in Slack is a thread again at the hourly pass (conversations.ts `convertBots`), shared as it is.
  for (const bot of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE bot = 1 AND parent_session IS NULL AND role IS NULL AND slack_thread_key IS NULL")) {
    const shared = madePrivate(tx.sql, bot);
    if (shared.length === 0) continue;
    for (const { s, rows } of shared) {
      setRows(tx, s, rows);
      tx.sendAccess(s.id);
    }
    const { audience, writers } = ownersAlone(bot.owner);
    const was = shared.map(({ s }) => ({ sid: s.id, audience: s.audience, writers: parse<unknown>(s.writers, null) }));
    tx.op({ by: "platform", name: "thread.writers", args: { sid: bot.id, writers: parse<string[]>(writers, []), was }, inverse: null, fields: {}, sessionId: bot.id, audience });
  }
}
