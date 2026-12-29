// Who spoke to a published bot, and what they said (design 031, 6.5): read back from Slack with the bot's token, and
// given to the bot's conversation as a turn, whose answer the thread's writer posts (6.4). The request that said so is
// a hint anyone with the app's secret can sign: the bot's owner can read it.
//
// Invariants:
// - nothing but the channel and the time comes from the request: the author, the text and the thread are Slack's, the
//   team is the install's, the member is the organization's own link;
// - a message is taken only where Slack says all that is asked of it. What is missing from its answer, or not as we
//   know it, is a no; only an author's team may be missing, as Slack leaves it out of some: nobody of another one is
//   linked, or in a channel that is not shared;
// - a message is taken as it was first said: one edited before we were told of it is not, whatever the request says of that;
// - without an answer the message waits, until it is too old to answer;
// - each message is settled once for an app (`bot_heard`), in the transaction that owes what follows from it;
// - a turn's id follows from its message, so one given to Org again, as when its answer was lost, is the same turn;
// - 👀 is on a message from when we are told of it, or know that it is the bot's, until its turn begins (marks.ts). It
//   comes off one that is not taken. No other step waits for it.

import type { Closed } from "../../auth/principal.js";
import { owed, RetryAfter } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { sessionKey } from "../../host-protocol/session-key.js";
import { turnIdFor } from "../../ids/slack-ids.js";
import type { Linked } from "../../slack-api/threads.js";
import { PERSON_SUBTYPES, slackApi, type SlackResult, slackTokenDead, slackUnanswered } from "../../slack-api/web-api.js";
import { conversationId, type OrgRpc, type SlackMessage, slackKey } from "../org/contract.js";
import type { BotAppsAt } from "./bot-apps.js";
import { gone, HEARD_MS, type Hint, type InSlack, type Notice, outOfTime, oweEyes, oweNotice, TOLD_MS, tokenOf } from "./bot-events.js";
import { readers } from "./bot-readers.js";
import { above, ABOVE_MAX, byAnApp, type Copy, isSaid, turnText } from "./bot-said.js";
import { marks } from "./marks.js";
import type { Names } from "./names.js";
import { links } from "./tables.js";
import { namedIn, said as tookOrNot, whom } from "./whom.js";

/** So soon after a message was written Slack may have told us of it and not find it yet: asked again, by the owed call's schedule. */
const LAG_MS = 15_000;
/** Told of it this soon after it was written, we were told when it was written. */
const AT_ONCE_MS = 10_000;
/** How soon it is asked again whom a message is for, while that is not known: then by the owed call's schedule. */
const WAITS_MS = 1_000;
const PAGE = 200;
/** How often Slack is asked for the newest of a thread that is longer than a page. */
const TRIES = 5;
/** Where a conversation is, and how far it was read, is forgotten when nothing was taken there for so long. */
const PLACE_MS = 30 * 24 * 60 * 60_000;

/** What a person said to the bot, all of it Slack's. */
interface Spoken {
  user: string;
  /** The first message of its thread, itself if it began one. */
  thread: string;
}

/** What it asks of others than Slack. */
export interface Takes {
  /** Org's: why the bot does not answer the member, or null. */
  closedTo(bot: string, member: string | null): Promise<Closed | null>;
  /** Org's, as the member who wrote it. */
  take(by: { user: string; member: string }, message: SlackMessage): ReturnType<OrgRpc["takeFromSlack"]>;
  /** What Slack calls people, asked as that app. */
  names(app: InSlack): Pick<Names, "ask" | "of">;
  /** What is owed so far is sent, beside this. */
  send(): void;
}

/** Owed: asks Slack for the message, and gives it to the bot's conversation there if the bot answers its author. */
export async function readHeard(at: BotAppsAt, hint: Hint, to: Takes): Promise<void> {
  const { attempt, channel, ts } = hint;
  const app = await tokenOf(at, attempt);
  // It is out of Slack since.
  if (!app) return;
  /** The conversation it is in, once it was to be given to it. */
  let session: string | null = null;
  const settle = (reason: string, then?: (sql: Sql) => void) => settled(at.sql, hint, app, reason, session, then);
  // Asked again: it may have been installed anew while this waited.
  const not = outOfTime(ts, app.since);
  if (not) return settle(not);
  /** Slack's answer; null when it is that the app is gone. */
  const ask = async <T>(method: string, body: Record<string, unknown>): Promise<(SlackResult & T) | null> => {
    const answer = (await slackApi(app.token, method, body)) as SlackResult & T;
    if (slackUnanswered(answer)) throw new RetryAfter(`${method}: ${answer.error}`, answer.retryAfterMs ?? 0);
    if (!slackTokenDead(answer)) return answer;
    gone(at, attempt, app);
    return null;
  };

  // By the message's own time, which finds a reply too: what the request says of its thread is not needed.
  const read = await ask<{ messages?: unknown }>("conversations.replies", { channel, ts, oldest: ts, latest: ts, inclusive: true, limit: 2 });
  if (!read) return;
  const found = read.ok && Array.isArray(read.messages);
  const copy = found ? (read.messages as (Copy | null)[]).find((m) => m?.ts === ts) : undefined;
  if (!copy && Date.now() < Number(ts) * 1_000 + LAG_MS) throw new RetryAfter(`conversations.replies: ${read.error ?? "not there"}`, 0);
  if (!found) return settle("not_readable");
  const said = copy ? spoken(copy, app) : "not_found";
  if (typeof said === "string") return settle(said);
  const direct = channel.startsWith("D");
  if (editedBefore(copy!, hint)) return settle("edited");
  if (!direct) {
    const message = { key: sessionKey(app.team, channel, said.thread), channel, ts };
    const named = typeof copy!.text === "string" ? namedIn(at.sql, copy!.text) : [];
    const is = at.sql.transaction(() => whom(at.sql, message, named));
    if ("waits" in is) throw new RetryAfter("whom it is for: the app named before it has not said", Math.min(is.ms, WAITS_MS));
    if (!is.apps.includes(app.bot)) return settle("not_spoken_to");
  }

  const info = await ask<{ channel?: Record<string, unknown> }>("conversations.info", { channel });
  if (!info) return;
  if (!info.ok || !(direct ? isDirect(info.channel, channel, said.user) : isPublic(info.channel, channel))) return settle("not_its_channel");

  const member = links.memberOf(at.sql, said.user) ?? null;
  let closed: string | null = await to.closedTo(app.bot, member);
  const inThread = said.thread !== ts;
  if (closed === null && member !== null) {
    // A direct message is one conversation, whatever thread of it is written in: the turn says under which it is answered.
    const place = { team: app.team, channel, thread: direct ? null : said.thread };
    session = conversationId(app.bot, slackKey(place));
    const since = offered(at.sql, session, hint, direct && !inThread ? null : said.thread);
    to.send();
    const linked = !direct && inThread ? await missed(ask, to, at.sql, { app, channel, thread: said.thread, ts, since, where: called(info.channel, channel) }) : [];
    if (!linked) return;
    const text = await turnText(copy!, app.user, direct ? "a DM" : called(info.channel, channel), linked, to.names(app));
    if (text === null) return settle("nothing");
    // Taken out of Slack since: a turn would run whose answer has nowhere to go.
    if (!isAsRead(at.sql, attempt, app)) return;
    const answer = await to.take({ user: said.user, member }, { ...place, bot: app.bot, text, id: await turnIdFor(session, ts), ...(direct && inThread ? { root: said.thread } : {}) });
    // Its id is of this message alone: a conflict is the same one, taken before with a name or a reply told otherwise.
    if (answer.ok) {
      const { sessionId, readBy } = answer;
      return settle("taken", (sql) => readers(sql, sessionId, { ...readBy, member, channel }));
    }
    if (answer.code === "idempotency_conflict") return settle("taken");
    if ((answer.status ?? 0) >= 500) throw new Error(`takeFromSlack: ${answer.code}`);
    // Out of the audience since it was asked, it is told so like anyone.
    closed = answer.reason ?? answer.code;
  }
  // It answers nobody now, so it does not say how to be answered either.
  if (closed !== null && closed !== "not_in_audience") return settle(closed);
  const why = member === null ? "not_linked" : "not_in_audience";
  // Shown where they wrote: in the thread, or beside a message that began none. A direct message is one place.
  settle(why, (sql) => tell(sql, { attempt, place: `${direct ? channel : `${channel}:${said.thread}`}:${said.user}`, channel, ...(inThread ? { thread: said.thread } : {}), to: { user: said.user, why } }));
}

/** The message is about to be given to its conversation: 👀 is on it until its turn begins, once however often this is tried. `under`: where it is answered. Returns the last one taken there. */
function offered(sql: Sql, session: string, { attempt, channel, ts, signed }: Hint, under: string | null): string | null {
  const now = Date.now();
  return sql.transaction(() => {
    const was = sql.exec<{ offered: string; read_to: string | null }>("SELECT offered, read_to FROM bot_place WHERE session_id = ?", session)[0];
    const old = [now - PLACE_MS, session];
    sql.exec("DELETE FROM marks WHERE thread_key IN (SELECT session_id FROM bot_place WHERE at < ? AND session_id != ?)", ...old);
    sql.exec("DELETE FROM bot_place WHERE at < ? AND session_id != ?", ...old);
    sql.exec("INSERT INTO bot_place (session_id, attempt, channel, offered, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET attempt = excluded.attempt, offered = excluded.offered, at = excluded.at", session, attempt, channel, ts, now);
    // Tried again, its turn may have begun since, and taken 👀 off.
    if (was?.offered !== ts) {
      marks.add(sql, session, ts, under);
      marks.eyes(sql, session, ts);
      if (!signed) oweEyes(sql, { attempt, channel, ts, on: true });
    }
    return was?.read_to ?? null;
  });
}

/** The conversation the message was given to, when this is asked again. A channel's messages are asked about one after another, so it is the last one given there. */
const offeredTo = (sql: Sql, { attempt, channel, ts }: Hint): string | null =>
  sql.exec<{ session_id: string }>("SELECT session_id FROM marks JOIN bot_place ON session_id = thread_key WHERE ts = ? AND attempt = ? AND channel = ?", ts, attempt, channel)[0]?.session_id ?? null;

/** Where in Slack a bot's conversation is, for 👀 on its messages; undefined for any other session. */
export const placeOf = (sql: Sql, session: string): { attempt: string; channel: string } | undefined => sql.exec<{ attempt: string; channel: string }>("SELECT attempt, channel FROM bot_place WHERE session_id = ?", session)[0];

/** What was said in the thread before the message and after the last one the bot took there, by others than the bot. Null: the app is gone. */
async function missed(
  ask: (method: string, body: Record<string, unknown>) => Promise<(SlackResult & { messages?: unknown; response_metadata?: { next_cursor?: unknown } }) | null>,
  to: Takes,
  sql: Sql,
  { app, channel, thread, ts, since, where }: { app: InSlack; channel: string; thread: string; ts: string; since: string | null; where: string },
): Promise<Linked[] | null> {
  /** What was said from `oldest` on, a page at most. `end`: it is not all, and what is missing is newer than that. Null: the app is gone. */
  const from = async (oldest: string | null): Promise<{ said: Copy[]; end: string | null } | "not_given" | null> => {
    const read = await ask("conversations.replies", { channel, ts: thread, latest: ts, ...(oldest ? { oldest } : {}), limit: PAGE });
    if (!read) return null;
    if (!read.ok || !Array.isArray(read.messages)) return "not_given";
    // Slack gives the first message whatever was asked, and both ends.
    const page = (read.messages as (Copy | null)[]).filter((m): m is Copy => typeof m?.ts === "string" && m.ts < ts && (!since || m.ts > since));
    return { said: page.filter((m) => isSaid(m) && m.user !== app.user), end: read.response_metadata?.next_cursor ? ((page.at(-1)?.ts as string | undefined) ?? thread) : null };
  };
  const read = await from(since);
  if (read === null) return null;
  if (read === "not_given") return NOT_GIVEN;
  let all = read.said;
  if (read.end) {
    // Slack gives a thread from its oldest end. So it is asked how far back a page reaches: the span is halved, as an
    // order of magnitude, between one that is more than a page and one that is all given; or it is read on from the
    // end of a page, where that is nearer.
    const replies = (part: { said: Copy[] }) => part.said.filter((m) => m.ts !== thread);
    let newest: Copy[] = [];
    let before = { said: replies(read), end: read.end };
    let [short, long] = [1, Math.max(2, Number(ts) - Number(since ?? thread))];
    for (let tries = 0; tries < TRIES && newest.length < ABOVE_MAX; tries++) {
      const halved = (Number(ts) - Math.sqrt(short * long)).toFixed(6);
      const start = halved > before.end ? halved : before.end;
      const part = await from(start);
      if (part === null) return null;
      if (part === "not_given") return NOT_GIVEN;
      const span = Number(ts) - Number(start);
      if (part.end) [long, before] = [span, { said: replies(part), end: part.end }];
      else [short, newest] = [span, start === before.end ? [...before.said, ...replies(part).filter((m) => (m.ts as string) > start)] : replies(part)];
    }
    // It is told that the newest were read, so without them it is given none.
    if (!newest.length) return TOO_MUCH;
    all = [...read.said.filter((m) => m.ts === thread), ...newest];
  }
  const people = [...new Set([...all.slice(0, 1), ...all.slice(-ABOVE_MAX)].flatMap((m) => (byAnApp(m) || typeof m.user !== "string" ? [] : [m.user])))];
  const answered = new Set<string>();
  await Promise.all(
    people.map(async (user) => {
      const member = links.memberOf(sql, user);
      if (member && (await to.closedTo(app.bot, member)) === null) answered.add(user);
    }),
  );
  return above(all, (user) => answered.has(user), where, read.end !== null);
}
const TOO_MUCH: Linked[] = [{ url: "", ok: false, here: true, reason: "too much was said there at once to find the newest" }];
const NOT_GIVEN: Linked[] = [{ url: "", ok: false, here: true, reason: "Slack did not give them" }];

const called = (c: Record<string, unknown> | undefined, id: string): string => (typeof c?.name === "string" ? `#${c.name}` : `channel ${id}`);

/** Who said it, or why it is nobody's word: an app wrote it, or somebody of another workspace. */
function spoken(m: Copy, app: InSlack): Spoken | "not_a_person" | "other_team" {
  if (m.type !== "message" || (m.subtype !== undefined && !PERSON_SUBTYPES.has(m.subtype as string))) return "not_a_person";
  if (byAnApp(m)) return "not_a_person";
  if (typeof m.user !== "string" || !/^[UW][A-Z0-9]+$/.test(m.user) || m.user === app.user || m.user === "USLACKBOT") return "not_a_person";
  for (const team of [m.team, m.user_team, m.source_team]) if (team !== undefined && team !== app.team) return "other_team";
  return { user: m.user, thread: typeof m.thread_ts === "string" ? m.thread_ts : (m.ts as string) };
}

/**
 * Whether it was edited, and we were told of it only then. Slack's copy says when it was last edited, not what it said
 * before: the edit may have added the bot's name, and an edit makes no message one to the bot.
 */
const editedBefore = ({ edited }: Copy, { ts, told }: Hint): boolean => {
  if (!edited || told < Number(ts) * 1_000 + AT_ONCE_MS) return false;
  // Slack gives the edit's time in whole seconds. One of no time is before.
  const at = Number((edited as { ts?: unknown }).ts);
  return !(told < (at + 1) * 1_000);
};

/** Public, not shared with another organization, and one the bot was invited to, which is the workspace's consent (6.3). */
const isPublic = (c: Record<string, unknown> | undefined, id: string): boolean =>
  c?.id === id && c.is_channel === true && c.is_member === true && c.is_private === false && c.is_ext_shared === false && c.is_org_shared === false && !c.is_im && !c.is_mpim && !c.is_group;

const isDirect = (c: Record<string, unknown> | undefined, id: string, user: string): boolean => c?.id === id && c.is_im === true && c.user === user;

/** The app is in Slack as it was when Slack was asked. */
const isAsRead = (sql: Sql, attempt: string, app: InSlack): boolean => sql.exec("SELECT 1 FROM bot_apps WHERE attempt = ? AND bot_token = ?", attempt, app.sealed).length > 0;

/** The message has its answer: once, and only while the app is as it was when Slack was asked. */
function settled(sql: Sql, hint: Hint, app: InSlack, reason: string, given: string | null, then?: (sql: Sql) => void): void {
  const { attempt, channel, ts, signed } = hint;
  const now = Date.now();
  const took = reason === "taken";
  const first = sql.transaction(() => {
    if (!isAsRead(sql, attempt, app)) return false;
    // Kept until a message that old is refused for its age.
    sql.exec("DELETE FROM bot_heard WHERE at < ?", now - 2 * HEARD_MS);
    if (!sql.exec("INSERT OR IGNORE INTO bot_heard (attempt, channel, ts, at) VALUES (?, ?, ?, ?) RETURNING ts", attempt, channel, ts, now).length) return false;
    then?.(sql);
    // Refused before it came to that this time, as when it is too old by now, it may have 👀 from the time before.
    const session = given ?? offeredTo(sql, hint);
    if (took) sql.exec("UPDATE bot_place SET read_to = MAX(?, COALESCE(read_to, '')) WHERE session_id = ?", ts, session);
    else if (signed || session) {
      if (session) marks.drop(sql, session, ts);
      oweEyes(sql, { attempt, channel, ts, on: false });
    }
    // What it took and names nobody after is its too; what it did not is not.
    const waited = tookOrNot(sql, channel, ts, app.bot, took);
    if (waited) owed.due(sql, waited);
    return true;
  });
  // Never text, channel or person.
  if (first) console.log(JSON.stringify({ level: "info", event: "slack.bot_message", bot: app.bot, attempt, result: reason }));
}

/** Owes a line, unless it was said there. `group`: the lines it goes in order with. */
export function tell(sql: Sql, notice: Omit<Notice, "until">, { group = notice.place, ...how }: { group?: string; at?: number; lasts?: number } = {}): void {
  const { attempt, place } = notice;
  const now = Date.now();
  sql.exec("DELETE FROM bot_notices WHERE at < ?", now - TOLD_MS);
  if (!sql.exec("INSERT OR IGNORE INTO bot_notices (attempt, place, at) VALUES (?, ?, ?) RETURNING place", attempt, place, now).length) return;
  oweNotice(sql, group, notice, how);
}
