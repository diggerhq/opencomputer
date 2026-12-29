// The check-in (design 028 5.10): the thought that always starts in a bot. One in which no turn has run for a day is owed
// one from the platform, whatever it arranged for itself. What it does with it, if anything, is the bot's.
//
// Invariants:
// - a rule over the rows, asked at Org's hourly pass (durable-object.ts, `age`), so there is nothing to arm, to lose or
//   to remove, and a bot that was there before the rule has it. It comes up to an hour after it is due;
// - only a turn's end counts, not `last_active_at`, which a title or a setting moves as well. The time one was sent is
//   kept too, so a thread whose computer never took it is not asked at every pass;
// - each doubles the wait to the next, up to a week, whatever became of it: a bot whose person does not answer, or whose
//   organization is out of credits, does not come back with it every day. Any other turn makes it a day again.

import { crockfordId } from "../../ids/crockford.js";
import type { Sql } from "../../durable/sql.js";
import { CHECK_IN_AFTER_MS, CHECK_IN_AFTER_MAX_MS, DAY_MS } from "./limits.js";
import type { SessionRec } from "./records.js";
import { ownerLeft } from "./schedule-rows.js";
import type { TurnEnd } from "./schedule-result.js";
import { summaryOf, working } from "./summary.js";
import type { Tx } from "./tx.js";

const CAUSE = "platform:check-in";

/** Since when nothing has run in it. */
const quietSince = (s: SessionRec): number => Date.parse(summaryOf(s).lastTurn?.endedAt ?? "") || s.created_at;

/** When it is next checked in on, if nothing else wakes it; null for a thread that is not. */
export function nextCheckIn(sql: Sql, s: SessionRec): number | null {
  // One still being published takes no message.
  const closed = s.bot_audience !== null && s.opened_at === null;
  if (s.bot !== 1 || closed || s.done_at !== null || ownerLeft(sql, s.id)) return null;
  return Math.max(quietSince(s), s.checked_at ?? 0) + Math.min(CHECK_IN_AFTER_MS * 2 ** s.checks, CHECK_IN_AFTER_MAX_MS);
}

/** Each bot that is due one is owed its turn. */
export function checkIn(tx: Tx): void {
  for (const s of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE bot = 1 AND done_at IS NULL")) {
    const due = nextCheckIn(tx.sql, s);
    const summary = summaryOf(s);
    if (due === null || due > tx.now || working(summary) || (summary.queued?.length ?? 0) > 0 || summary.inbox?.some((e) => e.error === null)) continue;
    tx.sql.exec("UPDATE session SET checked_at = ?, checks = checks + 1 WHERE id = ?", tx.now, s.id);
    tx.stamp("session", s.id);
    tx.accept(s.id, { id: crockfordId("tn", 12), kind: "turn", body: { input: words(tx.now - quietSince(s)), ifBusy: "queue" }, cause: CAUSE });
  }
}

/** It is a bot from now on: the first is a day from here, however long it was quiet before. */
export const startCheckIns = (tx: Tx, sid: string): void => void tx.sql.exec("UPDATE session SET checked_at = ?, checks = 0 WHERE id = ?", tx.now, sid);

/** Turns of a bot ended: any but a check-in makes the next one a day away again. */
export function checkedIn(tx: Tx, s: SessionRec, ended: TurnEnd[]): void {
  if (s.checks > 0 && ended.some((t) => t.cause !== CAUSE && t.kind !== "turn.refused")) tx.sql.exec("UPDATE session SET checks = 0 WHERE id = ?", s.id);
}

/** A turn that starts in a bot with nobody asking for anything: why it did, and the rest is the bot's. */
export const thought = (why: string): string =>
  `<platform-notice>\n${why} Nobody wrote this: what you make of it, if anything, is yours to decide. To say nothing, end with exactly <no-reply/>.\n</platform-notice>`;

function words(quiet: number): string {
  const days = Math.floor(quiet / DAY_MS);
  return thought(`Nothing has woken you for about ${days <= 1 ? "a day" : `${days} days`}, so OpenComputer did.`);
}
