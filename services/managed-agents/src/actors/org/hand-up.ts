// The hand-up (design 028 4.2): what was said in a bot's conversations reaches the bot's own thread, the self, as a
// turn of its own. The self is the first reader of its feed, and `session.told` is its cursor.
//
// The steps, each a transaction of its own, driven by the owed call `Bot.handUp` (durable-object.ts):
//   begin   with no range outstanding, waits until a conversation with something to tell has been quiet for
//           HANDUP_QUIET_MS, then fixes the range: `telling = e`. With one outstanding, takes it as it is.
//   send    the text of the rows `(told, telling]`, as an entry whose id follows from the bot and the range.
//   settle  once the self's log holds that entry: `told = telling`, `telling = null`, and the rest owed again.
//
// Invariants:
// - `told` moves only in `settle`, which runs only after the log answered that it holds the entry;
// - the range is stored before anything is sent and the rows never change, so every retry sends the same text under
//   the same id, and the log takes it once. No text is stored;
// - one range at a time: nothing fixes a range while `telling` is set;
// - a row is never passed over unseen: `told` only ever takes `telling`, and a range is every row between the two;
// - not lost: Org's hourly pass owes the call again for a bot with rows after `told` and none owed (`owedAgain`).

import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { isPerson } from "./audience.js";
import { feedRows, wordsOf, type BotEventRec, type BotNeed } from "./bot-feed.js";
import { iso } from "./iso.js";
import { parse } from "./parse-json.js";
import { readSession, type SessionRec } from "./records.js";
import type { Tx } from "./tx.js";

/** Why the self's turn runs (design 026 5.7). */
export const HANDUP_CAUSE = "platform:handup";
/** How long a conversation is quiet before what was said in it is handed up. */
export const HANDUP_QUIET_MS = 3 * 60 * 1_000;
/** The words one hand-up carries: more goes in the next, and one event larger than this goes alone. */
export const HANDUP_CHARS = 16_000;
export const HANDUP_CALL = "Bot.handUp";

const PAGE = 200;
const slot = (bot: string): string => `handup:${bot}`;

/** A bot a hand-up can be sent to: a self that is not Done. */
function tellable(sql: Sql, id: string): SessionRec | null {
  const s = readSession(sql, id);
  return s && s.bot === 1 && s.parent_session === null && s.done_at === null ? s : null;
}

/**
 * Step 1: a conversation's row for a person's message, or for the end of a turn a person was in, was written.
 * The call is owed for when the quiet is over, unless one is owed; `now`: at once, in place of one that waits.
 */
export function oweHandUp(tx: Tx, bot: string, now: boolean): void {
  if (now) owed.add(tx.sql, { group: slot(bot), key: slot(bot), call: HANDUP_CALL, body: { sessionId: bot, now: true }, at: tx.now });
  else if (!owed.has(tx.sql, slot(bot))) owed.add(tx.sql, { group: slot(bot), key: slot(bot), call: HANDUP_CALL, body: { sessionId: bot }, at: tx.now + HANDUP_QUIET_MS });
}

/**
 * When a hand-up is due (3.3), or null when nothing asks for one: the earliest time at which a conversation holding,
 * past `told`, a person's message or the end of a turn a person was in, has had no new row for HANDUP_QUIET_MS.
 */
export function handUpDue(sql: Sql, bot: string, told: number): number | null {
  const row = sql.exec<{ at: number | null }>(
    `SELECT MIN(newest) AS at FROM (
       SELECT (SELECT MAX(at) FROM bot_event AS last WHERE last.session_id = e.session_id) AS newest
       FROM bot_event AS e
       WHERE e.bot = ? AND e.n > ? AND (e.type = 'message.received' OR e.unasked = 0)
         AND e.session_id IN (SELECT id FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL)
       GROUP BY e.session_id)`,
    bot,
    told,
    bot,
  )[0];
  return row?.at === null || row?.at === undefined ? null : row.at + HANDUP_QUIET_MS;
}

/** The rows after `after`, up to `to` when given, a page at a time. */
function* rowsAfter(sql: Sql, bot: string, after: number, to?: number): Generator<BotEventRec> {
  for (let at = after; ; ) {
    const { rows, more } = feedRows(sql, bot, { after: at, limit: PAGE });
    for (const row of rows) {
      if (to !== undefined && row.n > to) return;
      yield row;
    }
    if (!more) return;
    at = rows.at(-1)!.n;
  }
}

/** Where a range that starts after `told` ends: the rows that fit the budget, one at least. Null: no rows. */
function rangeEnd(sql: Sql, bot: string, told: number): number | null {
  let end: number | null = null;
  let words = 0;
  for (const row of rowsAfter(sql, bot, told)) {
    words += wordsOf(row);
    if (end !== null && words > HANDUP_CHARS) break;
    end = row.n;
  }
  return end;
}

/** Fix the range of a bot with none outstanding: `telling`. False when it has no rows to tell. */
function fix(tx: Tx, bot: SessionRec): number | null {
  const end = rangeEnd(tx.sql, bot.id, bot.told ?? 0);
  if (end !== null) tx.sql.exec("UPDATE session SET telling = ? WHERE id = ? AND telling IS NULL", end, bot.id);
  return end;
}

/**
 * Org is about to owe a bot's own thread another turn (a report's digest, a schedule's run, a check-in, `tell`) while
 * rows wait: the quiet is not waited for. A range is fixed here, in that transaction, unless one is outstanding, and
 * the caller sends the hand-up ahead of its turn in the same ordered group; one sent from two places is one entry,
 * by its id. False: nothing to put ahead.
 */
export function handUpAhead(tx: Tx, sessionId: string): boolean {
  const bot = tellable(tx.sql, sessionId);
  return bot !== null && (bot.telling !== null || fix(tx, bot) !== null);
}

/** What the send needs: the range, and its text; null text when the range holds nothing to say. */
export interface HandUp {
  told: number;
  telling: number;
  text: string | null;
}

/** Step 2. `now`: the quiet is not waited for. Null: nothing to send, and what waits is owed for its time. */
export function beginHandUp(tx: Tx, botId: string, now: boolean): HandUp | null {
  const bot = tellable(tx.sql, botId);
  if (!bot) return null;
  const told = bot.told ?? 0;
  let telling = bot.telling;
  if (telling === null) {
    if (!now) {
      const due = handUpDue(tx.sql, bot.id, told);
      if (due === null) return null;
      if (due > tx.now) {
        // Not quiet yet: again when the earliest waiting conversation will be. Replaces the call being sent.
        owed.add(tx.sql, { group: slot(bot.id), key: slot(bot.id), call: HANDUP_CALL, body: { sessionId: bot.id }, at: due });
        return null;
      }
    }
    telling = fix(tx, bot);
    if (telling === null) return null;
  }
  return { told, telling, text: handUpText(tx.sql, bot.id, told, telling) };
}

/**
 * Step 4, after the self's log answered that it holds the entry: `told` takes `telling`. Rows that remain are owed
 * again: at once when the budget cut the range, else when their conversation is quiet.
 */
export function settleHandUp(tx: Tx, botId: string, range: Pick<HandUp, "told" | "telling">): void {
  const moved = tx.sql.exec("UPDATE session SET told = telling, telling = NULL WHERE id = ? AND telling = ? RETURNING id", botId, range.telling);
  if (moved.length === 0) return;
  const next = feedRows(tx.sql, botId, { after: range.telling, limit: 1 }).rows[0];
  if (!next) return;
  let words = wordsOf(next);
  for (const row of rowsAfter(tx.sql, botId, range.told, range.telling)) words += wordsOf(row);
  const cut = words > HANDUP_CHARS;
  // In place of the call being sent, whose row goes when it returns.
  owed.add(tx.sql, { group: slot(botId), key: slot(botId), call: HANDUP_CALL, body: { sessionId: botId, ...(cut ? { now: true } : {}) }, at: tx.now });
}

/** The hourly pass: every bot with rows after `told` and no call owed is owed one, so a call that died is not the end of it. */
export function owedAgain(tx: Tx): void {
  const bots = tx.sql.exec<{ id: string }>(
    `SELECT id FROM session WHERE bot = 1 AND parent_session IS NULL AND done_at IS NULL
       AND EXISTS (SELECT 1 FROM bot_event WHERE bot_event.bot = session.id AND bot_event.n > COALESCE(session.told, 0))`,
  );
  for (const bot of bots) if (!owed.has(tx.sql, slot(bot.id))) owed.add(tx.sql, { group: slot(bot.id), key: slot(bot.id), call: HANDUP_CALL, body: { sessionId: bot.id }, at: tx.now });
}

// ------------------------------------------------------------------ the text

/**
 * The first line of every hand-up. The runner says only that the message is the platform's (the cause of a message
 * does not reach it), so what the message is, is said here; and it holds of every range, also one whose last message
 * has no reply yet.
 */
export const HANDUP_OPENING =
  "What was said in your conversations since you were last told. Nobody is waiting on you for this: each conversation answers its own person, and has answered or is answering what is below. Lines marked > are quoted.";

const quote = (text: string): string =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
const when = (row: BotEventRec): string => `${iso(row.at).slice(0, 16).replace("T", " ")} UTC`;
const cutNote = (data: { truncated?: unknown }): string => (data.truncated === true ? " (cut at 100,000 characters; the whole is in that thread)" : "");

function needLine(need: BotNeed | undefined, opened: boolean): string {
  if (!need) return opened ? "A need was opened." : "A need was closed.";
  if (opened) {
    const options = need.options.length > 0 ? ` Options: ${need.options.map((o) => o.label).join("; ")}.` : "";
    return `You asked the person there (need ${need.id}):\n${quote(need.what)}${options}`;
  }
  const answer = need.answer?.text !== undefined ? `:\n${quote(need.answer.text)}` : need.answer?.option !== undefined && need.options[need.answer.option] ? `: "${need.options[need.answer.option]!.label}"` : ".";
  return `Need ${need.id} (${need.what.slice(0, 200)}) was closed as ${need.state}${need.state === "answered" ? answer : "."}`;
}

/** One event, named. Null for one that says nothing here. */
function line(sql: Sql, row: BotEventRec, gone: ReadonlySet<string>, inRange: ReadonlySet<string>): string | null {
  const data = parse<Record<string, unknown>>(row.data, {});
  const text = typeof data.text === "string" && data.text !== "" ? data.text : null;
  const unasked = data.unasked === true ? ", with no person in the turn" : "";
  const said = text === null ? "" : `\n${quote(text)}`;
  switch (row.type) {
    case "message.received":
      // Taken back within the range: as if not written.
      if (row.message_id !== null && gone.has(row.message_id)) return null;
      return `${isPerson(row.by) ? row.by : "A person"} wrote${cutNote(data)}:\n${quote(text ?? "")}`;
    case "message.withdrawn": {
      if (row.message_id !== null && inRange.has(row.message_id)) return null;
      // Its message was handed up before: said, with its first words from its own row, which does not change.
      const earlier = sql.exec<{ data: string }>("SELECT data FROM bot_event WHERE bot = ? AND session_id = ? AND message_id = ? AND type = 'message.received' AND n < ?", row.bot, row.session_id, row.message_id, row.n)[0];
      const was = earlier ? parse<{ text?: string }>(earlier.data, {}).text : undefined;
      return `${isPerson(row.by) ? row.by : "The person"} took back a message you were told of earlier, before it was read${was ? `. It began:\n${quote(was.slice(0, 200))}` : "."}`;
    }
    case "message.refused":
      return `A message of ${isPerson(row.by) ? row.by : "a person"} was not run (${String(data.reason ?? "refused")}): it was not read.`;
    case "message.sent":
      return `You replied there${unasked}${cutNote(data)}:${said}`;
    case "turn.silent":
      return "Your turn there ended with nothing said.";
    case "turn.failed": {
      const error = (data.error ?? {}) as { code?: unknown; message?: unknown };
      return `Your turn there failed${unasked} (${String(error.code ?? "failed")}${error.message ? `: ${String(error.message).slice(0, 500)}` : ""}).${text === null ? "" : ` Before that you had said${cutNote(data)}:${said}`}`;
    }
    case "turn.cancelled":
      return `Your turn there was stopped${unasked}.${text === null ? "" : ` Before that you had said${cutNote(data)}:${said}`}`;
    case "need.opened":
    case "need.closed":
      return needLine(data.need as BotNeed | undefined, row.type === "need.opened");
    default:
      // A harness's ask is answered in its thread; and a type this build does not know says nothing here.
      return null;
  }
}

/**
 * The text of a range, from its rows and from nothing that changes (4.2): by conversation, each in the order it first
 * spoke, its events in order, each named. Work beneath the bot and the bot's own thread are not in it: those report
 * to the self by their own path. Null when the range holds nothing to say.
 */
export function handUpText(sql: Sql, bot: string, told: number, telling: number): string | null {
  const rows = [...rowsAfter(sql, bot, told, telling)];
  const inRange = new Set<string>();
  const gone = new Set<string>();
  for (const row of rows) if (row.type === "message.received" && row.message_id !== null) inRange.add(row.message_id);
  for (const row of rows) if (row.type === "message.withdrawn" && row.message_id !== null && inRange.has(row.message_id)) gone.add(row.message_id);
  const talks = new Map<string, { key: string; lines: string[] }>();
  for (const row of rows) {
    let talk = talks.get(row.session_id);
    if (!talk) {
      const key = sql.exec<{ key: string }>("SELECT conversation_key AS key FROM session WHERE id = ? AND parent_session = ? AND conversation_key IS NOT NULL", row.session_id, bot)[0]?.key;
      if (key === undefined) continue;
      talks.set(row.session_id, (talk = { key, lines: [] }));
    }
    const said = line(sql, row, gone, inRange);
    if (said !== null) talk.lines.push(`[${when(row)}] ${said}`);
  }
  const parts: string[] = [];
  for (const [session, talk] of talks) if (talk.lines.length > 0) parts.push(`Conversation ${talk.key} (thread ${session}):\n\n${talk.lines.join("\n\n")}`);
  return parts.length === 0 ? null : [HANDUP_OPENING, ...parts].join("\n\n---\n\n");
}
