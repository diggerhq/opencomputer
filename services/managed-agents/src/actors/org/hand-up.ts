// The hand-up (design 028 4.2): what was said in a bot's conversations reaches the bot's own thread, the self, as a
// turn of its own. The self is the first reader of its feed, and `session.told` is its cursor.
//
// The steps, each a transaction of its own, driven by the owed call `Bot.handUp` (durable-object.ts):
//   begin   with no range outstanding, waits until a conversation with something to tell has been quiet for
//           HANDUP_QUIET_MS, then fixes the range: `telling = e`. With one outstanding, takes it as it is.
//   send    the text of the rows `(told, telling]`, as an entry whose id follows from the bot and the range.
//   settle  once the runner has taken that entry as a turn: `told = telling`, `telling = null`, and the rest owed
//           again. Until then the range stays outstanding, and the self's next summary brings the call back.
//
// Invariants:
// - `told` moves only in `settle`, which runs only after the self's log answered that the entry was delivered (or
//   refused for good, which the self's thread then shows as a turn not run);
// - the range is stored before anything is sent and the rows never change, so every retry sends the same text under
//   the same id, and the log takes it once. No text is stored;
// - one range at a time: nothing fixes a range while `telling` is set;
// - a row is never passed over unseen: `told` only ever takes `telling`, and a range is every row between the two;
// - the text is what is budgeted, as it is sent: a range's text is within HANDUP_CHARS but for one event's line, which
//   is cut to it, so no hand-up is larger than the runner takes. The self is told of every event, not every character;
// - not lost: Org's hourly pass owes the call again for a bot with a range outstanding or a hand-up due, and none
//   owed (`owedAgain`).

import { createHash } from "node:crypto";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { cutText } from "../../encoding/cut-text.js";
import { crockfordId } from "../../ids/crockford.js";
import { isPerson } from "./audience.js";
import { isSelf } from "./conversations.js";
import { feedRows, type BotEventRec, type BotNeed } from "./bot-feed.js";
import { iso } from "./iso.js";
import { parse } from "./parse-json.js";
import { readSession, type SessionRec } from "./records.js";
import { HANDUP_CAUSE } from "../session-log/contract.js";
import type { Tx } from "./tx.js";

export { HANDUP_CAUSE };
/** How long a conversation is quiet before what was said in it is handed up. */
export const HANDUP_QUIET_MS = 3 * 60 * 1_000;
/** The text one hand-up carries, in characters as sent: more goes in the next, and one event larger than this is cut to it. */
export const HANDUP_CHARS = 16_000;
/** The rows one hand-up covers at most: events that say nothing cost no characters. */
export const HANDUP_ROWS = 1_000;
/** After the runner's queue was full: the same entry again, this much later. */
export const HANDUP_RETRY_MS = 60 * 1_000;
/** No text is sent past this, whatever rendered it (a range fixed by an earlier build's renderer): under the runner's 100,000. */
const HANDUP_TEXT_MAX = 64_000;
export const HANDUP_CALL = "Bot.handUp";

const PAGE = 200;
const slot = (bot: string): string => `handup:${bot}`;

/** The id of a range's entry: a turn's, so the runner runs the entry under it and one delivered twice runs once. */
export const handUpId = (bot: string, told: number, telling: number): string => crockfordId("tn", 12, createHash("sha256").update(JSON.stringify(["handup", bot, told, telling])).digest());

/**
 * The dismiss that puts a refused hand-up's entry away. Of the admission the log refused it under (`EntryOutcome.n`):
 * its id follows from the entry and that, so two calls that read the same refusal send one dismiss, and the same
 * range taken anew and refused again sends another; and its body names the admission, so it removes that one and
 * no later taking of the same id. A log that names no admission (an older one) gets a dismiss of an id of its own,
 * by the entry's id alone.
 */
export function dismissOf(id: string, admission: number | undefined): { id: string; kind: "dismiss"; body: { entryId: string; admission?: number } } {
  if (admission === undefined) return { id: crockfordId("ds", 12), kind: "dismiss", body: { entryId: id } };
  return { id: crockfordId("ds", 12, createHash("sha256").update(JSON.stringify(["handup-dismiss", id, admission])).digest()), kind: "dismiss", body: { entryId: id, admission } };
}

/** A bot a hand-up can be sent to: a self that is not Done. */
function tellable(sql: Sql, id: string): SessionRec | null {
  const s = readSession(sql, id);
  return s && isSelf(s) && s.done_at === null ? s : null;
}

/**
 * Step 1: a conversation's row that the self is to be told of was written. The call is owed for when the quiet is
 * over, unless one is owed; `now`: at once, in place of one that waits.
 */
export function oweHandUp(tx: Tx, bot: string, now: boolean): void {
  if (now) owed.add(tx.sql, { group: slot(bot), key: slot(bot), call: HANDUP_CALL, body: { sessionId: bot, now: true }, at: tx.now });
  else if (!owed.has(tx.sql, slot(bot))) owed.add(tx.sql, { group: slot(bot), key: slot(bot), call: HANDUP_CALL, body: { sessionId: bot }, at: tx.now + HANDUP_QUIET_MS });
}

const CONVERSATION = "e.session_id IN (SELECT id FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL)";

/**
 * When a hand-up is due (3.3), or null when nothing asks for one. What asks: past `told`, in a conversation, a
 * person's message, the end of a turn a person was in, or a message taken back after the self was told of it. Due
 * once that conversation has had no new row for HANDUP_QUIET_MS; and at once for a conversation's first turn end,
 * so the self learns of a new talk while it is new. Read from the rows alone, so whichever call asks, it is the same.
 */
export function handUpDue(sql: Sql, bot: string, told: number): number | null {
  const quiet = sql.exec<{ at: number | null }>(
    `SELECT MIN(newest) AS at FROM (
       SELECT (SELECT last.at FROM bot_event AS last WHERE last.session_id = e.session_id ORDER BY last.n DESC LIMIT 1) AS newest
       FROM bot_event AS e
       WHERE e.bot = ? AND e.n > ? AND (e.type = 'message.received' OR e.unasked = 0 OR (e.type = 'message.withdrawn' AND json_extract(e.data, '$.untold') IS NULL))
         AND ${CONVERSATION}
       GROUP BY e.session_id)`,
    bot,
    told,
    bot,
  )[0]?.at;
  const first = sql.exec<{ at: number | null }>(
    `SELECT MIN(e.at) AS at FROM bot_event AS e
     WHERE e.bot = ? AND e.n > ? AND e.unasked = 0 AND ${CONVERSATION}
       AND NOT EXISTS (SELECT 1 FROM bot_event AS p WHERE p.session_id = e.session_id AND p.n < e.n AND p.unasked = 0)`,
    bot,
    told,
    bot,
  )[0]?.at;
  const due = [quiet === null || quiet === undefined ? null : quiet + HANDUP_QUIET_MS, first ?? null].filter((at): at is number => at !== null);
  return due.length === 0 ? null : Math.min(...due);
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

/** Fix the range of a bot with none outstanding: `telling`. Null when it has no rows to tell. */
function fix(tx: Tx, bot: SessionRec): number | null {
  const { end } = render(tx.sql, bot.id, bot.told ?? 0);
  if (end !== null) tx.sql.exec("UPDATE session SET telling = ? WHERE id = ? AND telling IS NULL", end, bot.id);
  return end;
}

/**
 * Org is about to owe a bot's own thread another turn (a report's digest, a schedule's run, a check-in, `tell`) while
 * rows wait: the quiet is not waited for. A range is fixed here, in that transaction, unless one is outstanding, and
 * the hand-up's own call is owed at once. The caller also tries it ahead of its turn, in its turn's ordered group, so
 * it is the earlier entry when it can be; that try never holds the turn back (durable-object.ts), and one sent from
 * two places is one entry, by its id. False: nothing to put ahead.
 */
export function handUpAhead(tx: Tx, sessionId: string): boolean {
  const bot = tellable(tx.sql, sessionId);
  if (bot === null || (bot.telling === null && fix(tx, bot) === null)) return false;
  if (owed.body(tx.sql, slot(bot.id)) === undefined || bot.telling === null) oweHandUp(tx, bot.id, true);
  return true;
}

/** What the send needs: the range, its entry's id, and its text; null text when the range holds nothing to say. */
export interface HandUp {
  told: number;
  telling: number;
  id: string;
  text: string | null;
}

type Owed = { now?: boolean; retry?: boolean } | undefined;

/** Step 2. `now`: the quiet is not waited for. Null: nothing to send, and what waits is owed for its time. */
export function beginHandUp(tx: Tx, botId: string, now: boolean): HandUp | null {
  const bot = tellable(tx.sql, botId);
  if (!bot) return null;
  const from = bot.told ?? 0;
  let telling = bot.telling;
  if (telling === null) {
    if (!now) {
      const due = handUpDue(tx.sql, bot.id, from);
      if (due === null) return null;
      if (due > tx.now) {
        // Not quiet yet: again when the earliest waiting conversation will be. Replaces the call being sent, but
        // not one owed at once (the rest of a range the budget cut): a try ahead of another turn finds that one here.
        if ((owed.body(tx.sql, slot(bot.id)) as Owed)?.now !== true)
          owed.add(tx.sql, { group: slot(bot.id), key: slot(bot.id), call: HANDUP_CALL, body: { sessionId: bot.id }, at: due });
        return null;
      }
    }
    telling = fix(tx, bot);
    if (telling === null) return null;
  }
  return { told: from, telling, id: handUpId(bot.id, from, telling), text: render(tx.sql, bot.id, from, telling).text };
}

/**
 * Step 4, after the self's log answered that the runner took the entry: `told` takes `telling`. What then waits is
 * owed again: at once when the budget cut the range, else when it is due.
 */
export function settleHandUp(tx: Tx, botId: string, range: Pick<HandUp, "told" | "telling">): void {
  const moved = tx.sql.exec("UPDATE session SET told = telling, telling = NULL WHERE id = ? AND telling = ? RETURNING id", botId, range.telling);
  if (moved.length === 0) return;
  // The budget cut it when a range fixed now from the same place would end there too, with rows beyond.
  const again = render(tx.sql, botId, range.told);
  const cut = again.end === range.telling && again.more;
  const due = cut ? tx.now : handUpDue(tx.sql, botId, range.telling);
  // In place of the call being sent, whose row goes when it returns.
  if (due !== null) owed.add(tx.sql, { group: slot(botId), key: slot(botId), call: HANDUP_CALL, body: { sessionId: botId, ...(cut ? { now: true } : {}) }, at: Math.max(due, tx.now) });
}

/**
 * The runner's queue was full: the same range again after HANDUP_RETRY_MS. `retry` keeps the self's summaries from
 * bringing it sooner. Only while that range is the one outstanding, as `settleHandUp`: the dismiss was awaited, and
 * a call that overlapped may have sent the range and owed what follows it, which this must leave as it is.
 */
export function retryHandUp(tx: Tx, botId: string, range: Pick<HandUp, "told" | "telling">): void {
  if (tx.sql.exec("SELECT 1 FROM session WHERE id = ? AND telling = ? AND COALESCE(told, 0) = ?", botId, range.telling, range.told).length === 0) return;
  owed.add(tx.sql, { group: slot(botId), key: slot(botId), call: HANDUP_CALL, body: { sessionId: botId, retry: true }, at: tx.now + HANDUP_RETRY_MS });
}

/**
 * A summary of a bot's own thread was accepted while a range is outstanding (step 3). Its inbox names the entries
 * that wait: when the range's entry is not one of them, the log has an outcome for it, and the call is owed to read it.
 */
export function selfHeard(tx: Tx, s: SessionRec, inbox: readonly { id: string; error: unknown }[]): void {
  if (s.bot !== 1 || s.parent_session !== null || s.telling === null) return;
  const id = handUpId(s.id, s.told ?? 0, s.telling);
  if (inbox.some((entry) => entry.id === id && entry.error === null)) return;
  if ((owed.body(tx.sql, slot(s.id)) as Owed)?.retry === true) return;
  owed.add(tx.sql, { group: slot(s.id), key: slot(s.id), call: HANDUP_CALL, body: { sessionId: s.id }, at: tx.now });
}

/**
 * The hourly pass: every bot with a range outstanding, or a hand-up due, and no call owed is owed one, so a call that
 * died is not the end of it. A bot whose rows past `told` ask for none (work beneath it failed, say) is owed nothing.
 */
export function owedAgain(tx: Tx): void {
  const bots = tx.sql.exec<{ id: string; told: number | null; telling: number | null }>(
    `SELECT id, told, telling FROM session WHERE bot = 1 AND parent_session IS NULL AND done_at IS NULL
       AND (telling IS NOT NULL OR EXISTS (SELECT 1 FROM bot_event WHERE bot_event.bot = session.id AND bot_event.n > COALESCE(session.told, 0)))`,
  );
  for (const bot of bots) {
    if (owed.has(tx.sql, slot(bot.id))) continue;
    const due = bot.telling !== null ? tx.now : handUpDue(tx.sql, bot.id, bot.told ?? 0);
    if (due !== null) owed.add(tx.sql, { group: slot(bot.id), key: slot(bot.id), call: HANDUP_CALL, body: { sessionId: bot.id }, at: Math.max(due, tx.now) });
  }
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
/** A line within the budget: one event larger than it is given in part, and says so and where the whole is. */
const fit = (text: string): string => (text.length <= HANDUP_CHARS ? text : `${cutText(text, HANDUP_CHARS)}\n(Cut here: the first ${HANDUP_CHARS.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters. The whole is in that conversation's thread.)`);

function needLine(need: BotNeed | undefined, opened: boolean): string {
  if (!need) return opened ? "A need was opened." : "A need was closed.";
  if (opened) {
    const options = need.options.length > 0 ? ` Options: ${need.options.map((o) => o.label).join("; ")}.` : "";
    return `You asked the person there (need ${need.id}):\n${quote(need.what)}${options}`;
  }
  const answer = need.answer?.text !== undefined ? `:\n${quote(need.answer.text)}` : need.answer?.option !== undefined && need.options[need.answer.option] ? `: "${need.options[need.answer.option]!.label}"` : ".";
  return `Need ${need.id} (${cutText(need.what, 200)}) was closed as ${need.state}${need.state === "answered" ? answer : "."}`;
}

/** Whether a message was taken back before any range held it (`untold`, bot-feed.ts): the self is told of neither. */
const untold = (sql: Sql, row: BotEventRec): boolean =>
  row.message_id !== null && sql.exec("SELECT 1 FROM bot_event WHERE session_id = ? AND message_id = ? AND type = 'message.withdrawn' AND json_extract(data, '$.untold') = 1 LIMIT 1", row.session_id, row.message_id).length > 0;

/** One event, named. Null for one that says nothing here. */
function line(sql: Sql, row: BotEventRec): string | null {
  const data = parse<Record<string, unknown>>(row.data, {});
  const text = typeof data.text === "string" && data.text !== "" ? data.text : null;
  const unasked = data.unasked === true ? ", with no person in the turn" : "";
  const said = text === null ? "" : `\n${quote(text)}`;
  switch (row.type) {
    case "message.received":
      return untold(sql, row) ? null : `${isPerson(row.by) ? row.by : "A person"} wrote${cutNote(data)}:\n${quote(text ?? "")}`;
    case "message.withdrawn":
      // Of a message the self was told of, or is being told of in a range fixed before this: said, plainly.
      return data.untold === true ? null : `${isPerson(row.by) ? row.by : "The person"} took back an earlier message here, before it was read.`;
    case "message.refused":
      return `A message of ${isPerson(row.by) ? row.by : "a person"} was not run (${String(data.reason ?? "refused")}): it was not read.`;
    case "message.sent":
      return `You replied there${unasked}${cutNote(data)}:${said}`;
    case "turn.silent":
      return "Your turn there ended with nothing said.";
    case "turn.failed": {
      const error = (data.error ?? {}) as { code?: unknown; message?: unknown };
      return `Your turn there failed${unasked} (${String(error.code ?? "failed")}${error.message ? `: ${cutText(String(error.message), 500)}` : ""}).${text === null ? "" : ` Before that you had said${cutNote(data)}:${said}`}`;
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

const SEPARATOR = "\n\n---\n\n";

/**
 * A range and its text, from its rows and from nothing that changes (4.2): by conversation, each in the order it first
 * spoke, its events in order, each named. Work beneath the bot and the bot's own thread are not in it: those report
 * to the self by their own path. `to`: the range `(after, to]`, fixed before. Without it, where a range from `after`
 * ends: the rows whose text fits HANDUP_CHARS, HANDUP_ROWS at most and one at least; `more`: rows lie beyond it.
 * Text null: the range holds nothing to say.
 */
function render(sql: Sql, bot: string, after: number, to?: number): { end: number | null; more: boolean; text: string | null } {
  const talks = new Map<string, { head: string; lines: string[] } | null>();
  let end: number | null = null;
  let more = false;
  let chars = 0;
  let count = 0;
  for (const row of rowsAfter(sql, bot, after, to)) {
    let talk = talks.get(row.session_id);
    if (talk === undefined) {
      const key = sql.exec<{ key: string }>("SELECT conversation_key AS key FROM session WHERE id = ? AND parent_session = ? AND conversation_key IS NOT NULL", row.session_id, bot)[0]?.key;
      talk = key === undefined ? null : { head: `Conversation ${key} (thread ${row.session_id}):`, lines: [] };
    }
    const named = talk === null ? null : line(sql, row);
    const said = named === null ? null : fit(`[${when(row)}] ${named}`);
    // What the row adds to the text as it is joined below: its line, and its conversation's heading before its first.
    const cost = said === null ? 0 : said.length + 2 + (talk!.lines.length === 0 ? talk!.head.length + SEPARATOR.length : 0);
    if (to === undefined && end !== null && (chars + cost > HANDUP_CHARS || count >= HANDUP_ROWS)) {
      more = true;
      break;
    }
    talks.set(row.session_id, talk);
    if (said !== null) talk!.lines.push(said);
    chars += cost;
    count += 1;
    end = row.n;
  }
  const parts: string[] = [];
  for (const talk of talks.values()) if (talk && talk.lines.length > 0) parts.push(`${talk.head}\n\n${talk.lines.join("\n\n")}`);
  const text = parts.length === 0 ? null : [HANDUP_OPENING, ...parts].join(SEPARATOR);
  return { end, more, text: text === null || text.length <= HANDUP_TEXT_MAX ? text : `${cutText(text, HANDUP_TEXT_MAX)}\n(Cut here. The whole is in the conversations' threads.)` };
}

/** The text of a fixed range; null when it holds nothing to say. */
export const handUpText = (sql: Sql, bot: string, told: number, telling: number): string | null => render(sql, bot, told, telling).text;
