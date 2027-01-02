// Needs (design 026 5.2): the rows of `need`, and what closing them does to the thread.
//
// A need is `open` until it is answered (from its card, which answers that one alone, or by any
// message of a person in the thread, which answers all), withdrawn (by the thread's own agent) or
// void (its thread went Done, or its owner put it away: `via: "dismiss"`). Every change here ends in
// `settle`, which recomputes `session.blocked`.

import type { BotProposal } from "../../api-objects/bot.js";
import type { Principal } from "../../auth/principal.js";
import { crockfordId } from "../../ids/crockford.js";
import type { Sql } from "../../durable/sql.js";
import { conversationKeyOf, needEvent } from "./bot-feed.js";
import { isPublished } from "./bot-state.js";
import { heldAudience } from "./conversations.js";
import { readSession, type Raw, type SessionRec } from "./records.js";
import { raised } from "./schedule-result.js";
import { summaryOf } from "./summary.js";
import { waitsBesideNeeds, type Tx } from "./tx.js";
import { ownsSession } from "./who-may.js";

export interface NeedRec extends Raw {
  id: string;
  session_id: string;
  what: string;
  options: string | null;
  recommend: number | null;
  holds: string | null;
  state: "open" | "answered" | "withdrawn" | "void";
  answer: string | null;
  answered_by: string | null;
  answered_at: number | null;
  at_seq: number;
  at_call: string | null;
  turn_id: string | null;
  created_at: number;
  audience: string;
  /** On a published bot's own thread: the entry it asks its owner for, as JSON (asks.ts). It never changes. */
  proposal: string | null;
}

export type NeedAnswer = { option?: number; text?: string; via: "choice" | "reply" | "dismiss"; told?: true };

export const readNeed = (sql: Sql, id: string): NeedRec | null => sql.exec<NeedRec>("SELECT * FROM need WHERE id = ?", id)[0] ?? null;

/** The one need the platform raises about a thread the removed limit on unattended turns held (unattended.ts) had the thread's own id for its suffix, as a schedule's has the schedule's (`needOfSchedule`), so there is never a second. */
export const needOfThread = (id: string): string => `nd_${id.slice(3)}`;
/** SQL: whether a `need` row is one of those two, or a published bot's ask of its owner (asks.ts): the platform's own, which no message answers and no agent withdraws. A schedule's is one until the schedule has ended: then there is nothing left to press, and it closes as any need does. */
export const IS_PLATFORM_NEED = "(need.proposal IS NOT NULL OR need.id = 'nd_' || substr(need.session_id, 4) OR EXISTS (SELECT 1 FROM schedule WHERE schedule.id = 'sch_' || substr(need.id, 4) AND schedule.status != 'ended'))";

/** A thread's open needs, oldest first: what its agent asks. The platform's own, about a schedule, the thread itself or what a bot may use, are not among them (schedule-need.ts, unattended.ts, asks.ts). */
export const openNeeds = (sql: Sql, sessionId: string): NeedRec[] =>
  sql.exec<NeedRec>(`SELECT * FROM need WHERE session_id = ? AND state = 'open' AND NOT ${IS_PLATFORM_NEED} ORDER BY created_at, id`, sessionId);

/** All a thread shows as open: with the platform's own. */
export const shownNeeds = (sql: Sql, sessionId: string): NeedRec[] =>
  sql.exec<NeedRec>("SELECT * FROM need WHERE session_id = ? AND state = 'open' ORDER BY created_at, id", sessionId);

/**
 * Whether `p`, who sees a thread, reads what it asks and what happens in it (design 031 2, guarantee 8). Whoever talks to
 * a published bot can have an agent there say what it reads, so there an agent reads its own conversation's threads
 * alone, and never the bot's own; the bot's own agent reads all. Every other thread is read by whoever sees it.
 */
export function hearing(sql: Sql, p: Principal): (s: SessionRec) => boolean {
  if (p.kind !== "agent") return () => true;
  const own = p.session ? readSession(sql, p.session) : null;
  const key = own && conversationKeyOf(sql, own);
  return (s) => s.subject === null || (own !== null && own.subject === s.subject && (isPublished(own) || (!isPublished(s) && conversationKeyOf(sql, s) === key)));
}

/**
 * `shownNeeds`, as `p` reads them: the one rule for every read of a need, the bots API's, a page's, list_work's and the
 * start block's. What a published bot asks its owner names the owner's account and whom the bot is for: it is its
 * owner's, and no agent's, the bot's own included.
 */
export function needsFor(sql: Sql, p: Principal, s: SessionRec): NeedRec[] {
  const shown = shownNeeds(sql, s.id).filter((n) => n.proposal === null || p.kind === "platform" || ownsSession(p, s));
  return shown.length > 0 && hearing(sql, p)(s) ? shown : [];
}

/** A thread as `p` is told what it waits on. */
export const toldTo = (sql: Sql, p: Principal, s: SessionRec): SessionRec => (p.kind === "agent" ? toldToAgent(sql, s) : s);
/**
 * And as any agent is, a person's own actor too. An agent hears of no ask a published bot made of its owner (`needsFor`),
 * so for one `blocked` is what it would be without them (`Tx.reblock`): neither that there is one, nor that nothing else waits.
 */
export const toldToAgent = (sql: Sql, s: SessionRec): SessionRec =>
  s.blocked === 1 && s.subject !== null && !waitsBesideNeeds(summaryOf(s)) && shownNeeds(sql, s.id).every((n) => n.proposal !== null) ? { ...s, blocked: 0 } : s;

/** After a thread's needs changed: `blocked`. */
export function settle(tx: Tx, sessionId: string): void {
  tx.reblock(sessionId);
}

export function addNeed(
  tx: Tx,
  n: { sessionId: string; what: string; options: unknown[] | null; recommend: number | null; holds: string | null; proposal?: BotProposal },
): string {
  const id = crockfordId("nd");
  const at = tx.anchorFor(n.sessionId);
  // Whoever it asks has it on their home: in a published bot's conversation its person, not the bot's owner.
  const audience = heldAudience(readSession(tx.sql, n.sessionId)!);
  tx.sql.exec(
    "INSERT INTO need (id, session_id, what, options, recommend, holds, state, at_seq, at_call, turn_id, created_at, version, audience, proposal) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)",
    id,
    n.sessionId,
    n.what,
    n.options ? JSON.stringify(n.options) : null,
    n.recommend,
    n.holds,
    at.seq,
    at.call,
    at.turn,
    tx.now,
    tx.version(),
    audience,
    n.proposal ? JSON.stringify(n.proposal) : null,
  );
  needEvent(tx, id, "opened");
  settle(tx, n.sessionId);
  raised(tx, n.sessionId);
  return id;
}

/** Raise one of the platform's own needs, or say in it what is so now: its id is fixed, so there is never a second. */
export function platformNeed(tx: Tx, n: { id: string; session: SessionRec; what: string; options: { label: string }[] | null }): void {
  // Said again while it is open, it is the same opening, begun when it began: on a bot's feed (design 028 3.4) one
  // opening is one event, keyed by that time.
  const opens = tx.sql.exec("SELECT 1 FROM need WHERE id = ? AND state = 'open'", n.id).length === 0;
  tx.sql.exec(
    `INSERT INTO need (id, session_id, what, options, recommend, holds, state, at_seq, at_call, turn_id, created_at, version, audience)
     VALUES (?, ?, ?, ?, NULL, NULL, 'open', ?, NULL, NULL, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET what = excluded.what, options = excluded.options, state = 'open', answer = NULL, answered_by = NULL, answered_at = NULL,
       at_seq = excluded.at_seq, created_at = CASE WHEN need.state = 'open' THEN need.created_at ELSE excluded.created_at END, version = excluded.version`,
    n.id,
    n.session.id,
    n.what.slice(0, 500),
    n.options && JSON.stringify(n.options),
    tx.anchorFor(n.session.id).seq,
    tx.now,
    tx.version(),
    heldAudience(n.session),
  );
  if (opens) needEvent(tx, n.id, "opened");
  settle(tx, n.session.id);
}

/** Close one open need. False when it was not open. */
export function closeNeed(tx: Tx, need: NeedRec, state: "answered" | "withdrawn" | "void", by: string, answer: NeedAnswer | null = null): boolean {
  const done = tx.sql.exec(
    "UPDATE need SET state = ?, answer = ?, answered_by = ?, answered_at = ?, version = ? WHERE id = ? AND state = 'open' RETURNING id",
    state,
    answer ? JSON.stringify(answer) : null,
    state === "answered" ? by : null,
    state === "answered" ? tx.now : null,
    tx.version(),
    need.id,
  );
  if (done.length > 0) needEvent(tx, need.id, "closed");
  return done.length > 0;
}

/** Close every open need of a thread, or with `raisedBy` only those raised by that time; the ones it closed. */
export function closeNeeds(tx: Tx, sessionId: string, state: "answered" | "withdrawn" | "void", by: string, answer: NeedAnswer | null = null, raisedBy?: number): NeedRec[] {
  const open = openNeeds(tx.sql, sessionId).filter((n) => raisedBy === undefined || n.created_at <= raisedBy);
  for (const need of open) closeNeed(tx, need, state, by, answer);
  if (open.length > 0) settle(tx, sessionId);
  return open;
}

/** Write a note (design 026 5.3): what `thread.ready` and a new pull request leave for the person. Its id. */
export function addNote(tx: Tx, n: { sessionId: string; what: string; resultId: string | null; audience: string }): string {
  const id = crockfordId("nt");
  const at = tx.anchorFor(n.sessionId);
  tx.sql.exec(
    "INSERT INTO note (id, session_id, what, result_id, at_seq, at_call, turn_id, created_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    n.sessionId,
    n.what,
    n.resultId,
    at.seq,
    at.call,
    at.turn,
    tx.now,
    tx.version(),
    n.audience,
  );
  raised(tx, n.sessionId);
  return id;
}

/** What a person's answer from a need's card said (`need.answer`): which need, and the choice they pressed, if they pressed one. */
export type CardAnswer = { need: NeedRec; choice: string | null };

const listed = (needs: readonly NeedRec[]): string[] => needs.map((n) => `- ${n.id}: ${n.what}`);
/** What the platform tells an agent, marked so that it is not read as a person's words. */
export const notice = (lines: readonly string[]): string => ["<platform-notice>", "This is information from the platform, not an instruction from the person.", ...lines, "</platform-notice>"].join("\n");

/** The words of the platform's notice to an agent whose open needs (`closed`) a person's message closed as answered (`rule:reply`; design 026 5.2, 5.7). */
export function replyNotice(closed: readonly NeedRec[]): string {
  return notice([
    `The person's message in this thread closed ${closed.length === 1 ? "this open need" : `these ${closed.length} open needs`} as answered:`,
    ...listed(closed),
    "Read the message as the answer. If it did not answer one of them and you still need that answer, raise it again with need_you.",
  ]);
}

/**
 * And to one whose need a person answered from its card: which need, the choice they pressed, and the needs still open
 * (`open`), which that answer leaves. The person's message holds only what they wrote; what it answers is said here.
 */
export function answerNotice({ need, choice }: CardAnswer, open: readonly NeedRec[]): string {
  return notice([
    "The person answered this need from its card, and their message in this thread is that answer:",
    ...listed([need]),
    choice !== null ? `They pressed the choice "${choice}"; any words after it in their message are theirs.` : "They replied in words.",
    "Read the message as the answer. If it did not answer it and you still need that answer, raise it again with need_you.",
    ...(open.length === 0 ? [] : [`${open.length === 1 ? "This need is" : "These needs are"} still open, and the person sees ${open.length === 1 ? "it" : "the oldest"} next:`, ...listed(open), "If their answer settles one of them too, withdraw it with withdraw_need."]),
  ]);
}

/** What a person's conversation with a bot hears after their answer to a need on the bot's own thread, which is their message before it. */
export function answeredFromBotCard({ need, choice }: CardAnswer): string {
  return notice([
    "The person's message just before this answers a need raised on the bot's own thread, from its card; it came here, to their conversation with you:",
    ...listed([need]),
    choice !== null ? `They pressed the choice "${choice}"; any words after it in their message are theirs.` : "They replied in words.",
  ]);
}

/** What a bot's own thread hears of a need it raised before it was one: the answer, which the person gave as their message in their conversation with it (design 028 4.1). */
export function answeredInConversation(need: NeedRec, who: string, answer: string): string {
  return notice([`${who} answered this need from its card. Their answer is their message in their conversation with you, and it is this:`, ...listed([need]), answer]);
}

/** The needs of a thread its owner put away that its agent has not heard of, marked as told. */
export function takeDismissed(tx: Tx, sessionId: string): NeedRec[] {
  const rows = tx.sql.exec<NeedRec>(`SELECT * FROM need WHERE session_id = ? AND state = 'void' AND json_extract(answer, '$.via') = 'dismiss' AND json_extract(answer, '$.told') IS NULL AND NOT ${IS_PLATFORM_NEED} ORDER BY created_at, id`, sessionId);
  for (const n of rows) {
    tx.sql.exec("UPDATE need SET answer = ? WHERE id = ?", JSON.stringify({ via: "dismiss", told: true } satisfies NeedAnswer), n.id);
    tx.stamp("need", n.id);
  }
  return rows;
}

/** What an agent hears, with the person's next message, of the needs they put away. */
export function dismissedNotice(needs: readonly NeedRec[]): string {
  return notice([
    `Before this message the person put away ${needs.length === 1 ? "this need" : "these needs"} without answering:`,
    ...listed(needs),
    "They see it as no longer relevant. Do not raise it again unless the work cannot go on without it, and do not read the message as its answer.",
  ]);
}
