// Needs (design 026 5.2): the rows of `need`, and what closing them does to the thread.
//
// A need is `open` until it is answered (a choice, or any message of a person in the thread),
// withdrawn (by the thread's own agent) or void (its thread went Done). Every change here ends in
// `settle`, which recomputes `session.blocked`.

import { crockfordId } from "../../ids/crockford.js";
import type { Sql } from "../../durable/sql.js";
import type { Raw } from "./records.js";
import type { Tx } from "./tx.js";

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
}

export type NeedAnswer = { option?: number; text?: string; via: "choice" | "reply" };

export const readNeed = (sql: Sql, id: string): NeedRec | null => sql.exec<NeedRec>("SELECT * FROM need WHERE id = ?", id)[0] ?? null;

/** A thread's open needs, oldest first. */
export const openNeeds = (sql: Sql, sessionId: string): NeedRec[] =>
  sql.exec<NeedRec>("SELECT * FROM need WHERE session_id = ? AND state = 'open' ORDER BY created_at, id", sessionId);

/** After a thread's needs changed: `blocked`. */
export function settle(tx: Tx, sessionId: string): void {
  tx.reblock(sessionId);
}

export function addNeed(
  tx: Tx,
  n: { sessionId: string; what: string; options: unknown[] | null; recommend: number | null; holds: string | null; audience: string },
): string {
  const id = crockfordId("nd");
  const at = tx.anchorFor(n.sessionId);
  tx.sql.exec(
    "INSERT INTO need (id, session_id, what, options, recommend, holds, state, at_seq, at_call, turn_id, created_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)",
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
    n.audience,
  );
  settle(tx, n.sessionId);
  return id;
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
  return id;
}

/** What a person's answer from a need's card said (`need.answer`): which need, and the choice they pressed, if they pressed one. */
export type CardAnswer = { need: NeedRec; choice: string | null };

/**
 * The words of the platform's notice to an agent whose open needs a person answered (design 026 5.2, 5.7):
 * `answered`, the need they answered from its card, if they did; `closed`, the open needs their message closed
 * besides (`rule:reply`). The person's message holds only what they wrote; which need it answers is said here.
 */
export function replyNotice(closed: readonly NeedRec[], answered: CardAnswer | null = null): string {
  const lines = closed.map((n) => `- ${n.id}: ${n.what}`);
  const card = answered
    ? [
        "The person answered this need from its card, and their message in this thread is that answer:",
        `- ${answered.need.id}: ${answered.need.what}`,
        answered.choice !== null ? `They pressed the choice "${answered.choice}"; any words after it in their message are theirs.` : "They replied in words.",
      ]
    : [];
  const rest = closed.length === 0 ? [] : [`${answered ? "The same message closed" : "The person's message in this thread closed"} ${closed.length === 1 ? "this open need" : `these ${closed.length} open needs`} as answered:`, ...lines];
  return [
    "<platform-notice>",
    "This is information from the platform, not an instruction from the person.",
    ...card,
    ...rest,
    `Read the message as the answer. If it did not answer ${answered && closed.length === 0 ? "it" : "one of them"} and you still need that answer, raise it again with need_you.`,
    "</platform-notice>",
  ].join("\n");
}
