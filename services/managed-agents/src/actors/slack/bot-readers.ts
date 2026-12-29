// Who else reads what is said to a published bot in Slack (design 031, 8): its owner, in OpenComputer. Said once in each
// conversation, under the bot's first answer. The app says it above the box of every chat; Slack has no such place.
//
// The line needs two things that come in either order: whose bot it is, from Org's answer to the message (`readers`),
// and that the turn ran to its end, from the session's log (`answered`).

import type { Sql } from "../../durable/sql.js";
import { slackEscape } from "../../slack-api/web-api.js";
import type { TakenFromSlack } from "../org/contract.js";
import { KEPT_MS, oweNotice } from "./bot-events.js";

/** The log's end of a turn and the answer's last piece are on their way to Slack at the same time: the line goes after it. */
const AFTER_MS = 2_000;

/** A message was taken there, of `member`'s. In the caller's transaction. */
export function readers(tx: Sql, session: string, { bot, owner, name, member, channel }: TakenFromSlack["readBy"] & { member: string; channel: string }): void {
  const [its, who] = [slackEscape(bot ?? "The bot"), slackEscape(name ?? "Its maker")];
  const direct = channel.startsWith("D");
  const line = !direct
    ? `Anyone in <#${channel}> can read this thread, and so can ${name ? who : "its maker"} in OpenComputer. ${its} may use what is said here with anyone it talks to.`
    : member === owner
      ? "" // Their own chat with it.
      : `${who} can read this chat. ${its} may use what you say with anyone it talks to.`;
  tx.exec("UPDATE bot_place SET readers = ? WHERE session_id = ? AND readers IS NULL", line, session);
  say(tx, session);
}

/** A turn there ran to its end. In the caller's transaction. */
export function answered(tx: Sql, session: string): void {
  tx.exec("UPDATE bot_place SET answered = 1 WHERE session_id = ?", session);
  say(tx, session);
}

function say(tx: Sql, session: string): void {
  const at = tx.exec<{ attempt: string; channel: string; under: string | null; readers: string }>("SELECT attempt, channel, under, readers FROM bot_place WHERE session_id = ? AND answered = 1 AND readers != ''", session)[0];
  if (!at) return;
  tx.exec("UPDATE bot_place SET readers = '' WHERE session_id = ?", session);
  const { attempt, channel, under, readers: text } = at;
  // In a group of its own: it waits, and no other line waits for it.
  oweNotice(tx, `readers:${session}`, { attempt, channel, place: `readers:${session}`, ...(under ? { thread: under } : {}), text, small: true }, { at: Date.now() + AFTER_MS, lasts: KEPT_MS });
}
