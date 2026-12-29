// Who spoke to a published bot, and what they said (design 031, 6.5): read back from Slack with the bot's token. The
// request that said so is a hint anyone with the app's secret can sign: the bot's owner can read it.
//
// Invariants:
// - nothing but the channel and the time comes from the request: the author, the text and the thread are Slack's, the
//   team is the install's, the member is the organization's own link;
// - a message is taken only where Slack says all that is asked of it. What is missing from its answer, or not as we
//   know it, is a no; only an author's team may be missing, as Slack leaves it out of some: nobody of another one is
//   linked, or in a channel that is not shared;
// - a message is taken as it was first said: one edited before we were told of it is not, whatever the request says of that;
// - without an answer the message waits, until it is too old to answer;
// - each message is settled once for an app (`bot_heard`), in the transaction that owes what follows from it.

import type { Closed } from "../../auth/principal.js";
import { owed, RetryAfter } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { sessionKey } from "../../host-protocol/session-key.js";
import { PERSON_SUBTYPES, slackApi, type SlackResult, slackTokenDead, slackUnanswered } from "../../slack-api/web-api.js";
import type { BotAppsAt } from "./bot-apps.js";
import { gone, HEARD_MS, type Hint, type InSlack, type Notice, NOTICE_MS, outOfTime, TOLD_MS, tokenOf } from "./bot-events.js";
import { POST_SCHEDULE } from "./outbox.js";
import { links } from "./tables.js";
import { namedIn, said as tookOrNot, whom } from "./whom.js";

/** A message as Slack has it. Every field is what Slack sent, whatever that is. */
type Copy = Partial<Record<"type" | "subtype" | "ts" | "thread_ts" | "user" | "text" | "bot_id" | "app_id" | "bot_profile" | "team" | "user_team" | "source_team" | "edited", unknown>>;

/** So soon after a message was written Slack may have told us of it and not find it yet: asked again, by the owed call's schedule. */
const LAG_MS = 15_000;
/** Told of it this soon after it was written, we were told when it was written. */
const AT_ONCE_MS = 10_000;
/** How soon it is asked again whom a message is for, while that is not known: then by the owed call's schedule. */
const WAITS_MS = 1_000;

/** What a person said to the bot, all of it Slack's. */
interface Spoken {
  user: string;
  /** The first message of its thread, itself if it began one. */
  thread: string;
}

/** Owed: asks Slack for the message, and Org whether the bot takes one of its author's. `closedTo` is Org's. */
export async function readHeard(at: BotAppsAt, hint: Hint, closedTo: (bot: string, member: string | null) => Promise<Closed | null>): Promise<void> {
  const { attempt, channel, ts } = hint;
  const app = await tokenOf(at, attempt);
  // It is out of Slack since.
  if (!app) return;
  const settle = (reason: string, then?: (sql: Sql) => void) => settled(at.sql, hint, app, reason, then);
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
  const closed = await closedTo(app.bot, member);
  // It answers nobody now, so it does not say how to be answered either.
  if (closed !== null && closed !== "not_in_audience") return settle(closed);

  // Each direct message is a thread of its own to Slack, and one conversation to who writes them.
  const place = direct ? channel : `${channel}:${said.thread}`;
  if (closed === null) return settle("taken", (sql) => tell(sql, { attempt, place, channel, thread: said.thread }));
  const why = member === null ? "not_linked" : "not_in_audience";
  // Shown where they wrote: in the thread, or beside a message that began none.
  const thread = direct || said.thread !== ts ? { thread: said.thread } : {};
  settle(why, (sql) => tell(sql, { attempt, place: `${place}:${said.user}`, channel, ...thread, to: { user: said.user, why } }));
}

/** Who said it, or why it is nobody's word: an app wrote it, or somebody of another workspace. */
function spoken(m: Copy, app: InSlack): Spoken | "not_a_person" | "other_team" {
  if (m.type !== "message" || (m.subtype !== undefined && !PERSON_SUBTYPES.has(m.subtype as string))) return "not_a_person";
  // Slack marks what an app wrote with one of these, also when it wrote it as a person who let it.
  if (m.bot_id || m.app_id || m.bot_profile) return "not_a_person";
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

/** The message has its answer: once, and only while the app is as it was when Slack was asked. */
function settled(sql: Sql, { attempt, channel, ts }: Hint, app: InSlack, reason: string, then?: (sql: Sql) => void): void {
  const now = Date.now();
  const first = sql.transaction(() => {
    if (!sql.exec("SELECT 1 FROM bot_apps WHERE attempt = ? AND bot_token = ?", attempt, app.sealed).length) return false;
    // Kept until a message that old is refused for its age.
    sql.exec("DELETE FROM bot_heard WHERE at < ?", now - 2 * HEARD_MS);
    if (!sql.exec("INSERT OR IGNORE INTO bot_heard (attempt, channel, ts, at) VALUES (?, ?, ?, ?) RETURNING ts", attempt, channel, ts, now).length) return false;
    then?.(sql);
    // It answers nobody yet, so it has taken nothing: what follows in the thread is not its.
    const waited = tookOrNot(sql, channel, ts, app.bot, false);
    if (waited) owed.due(sql, waited);
    return true;
  });
  // Never text, channel or person.
  if (first) console.log(JSON.stringify({ level: "info", event: "slack.bot_message", bot: app.bot, attempt, result: reason }));
}

/** Owes a line, unless it was said there. */
function tell(sql: Sql, notice: Omit<Notice, "until">): void {
  const { attempt, place } = notice;
  const now = Date.now();
  sql.exec("DELETE FROM bot_notices WHERE at < ?", now - TOLD_MS);
  if (!sql.exec("INSERT OR IGNORE INTO bot_notices (attempt, place, at) VALUES (?, ?, ?) RETURNING place", attempt, place, now).length) return;
  const body: Notice = { ...notice, until: now + NOTICE_MS };
  owed.add(sql, { group: `bot:${attempt}:${place}`, call: "botNotice", body, schedule: { first: POST_SCHEDULE, every: NOTICE_MS } });
}
