// Letting go of what a limit since removed had stopped. A thread that ran many turns with no word from a person used to
// be held (`session.held`): its log refused more, its schedules were paused as `unattended`, reports of the threads under
// it waited, and a need asked for Resume. Nothing holds a thread now; what was held goes on once, by a migration's alarm,
// and so does one that an Undo of its Done brings back as it was (the `age` alarm).

import type { Sql } from "../../durable/sql.js";
import { Changes } from "./mutations/changes.js";
import { closeNeed, needOfThread, readNeed, settle } from "./needs.js";
import { parse } from "./parse-json.js";
import { readSession } from "./records.js";
import { pauseByPlatform } from "./schedule-result.js";
import { liveSchedules, ownerLeft, readRun, readSchedule } from "./schedule-rows.js";
import { runAgain } from "./schedules.js";
import type { Tx } from "./tx.js";

/** What waited: the endings of threads under it that it has not heard of, and the runs whose one time came meanwhile. */
type Held = { ns: number[]; runs: string[] };

/** Org's alarm purpose: held threads are to be let go. */
export const HELD_DUE = "held:due";

/** Set a held thread going: its need closed, its schedules, the runs that waited, and its reports as one wake. `by`: the person who pressed Resume. */
export function release(tx: Tx, sessionId: string, by: string | null = null): void {
  const s = readSession(tx.sql, sessionId);
  if (!s) return;
  tx.sql.exec("UPDATE session SET held = NULL WHERE id = ?", s.id);
  const need = readNeed(tx.sql, needOfThread(s.id));
  if (need?.state === "open") {
    if (by !== null) closeNeed(tx, need, "answered", by, { via: "choice" });
    else closeNeed(tx, need, "void", "platform");
    settle(tx, s.id);
  }
  const gone = ownerLeft(tx.sql, s.id);
  for (const l of liveSchedules(tx.sql, s.id)) {
    if (l.status !== "paused" || l.status_reason !== "unattended") continue;
    // With their owner gone they stay paused, for that.
    if (gone) {
      pauseByPlatform(tx, l, "owner_gone");
      continue;
    }
    const ch = new Changes(tx, "platform");
    ch.set("schedule", l.id, { status: "active", status_by: "platform", status_reason: null });
    ch.op({ name: "schedule.change", args: { sid: s.id, scheduleId: l.id, status: "active" }, sessionId: s.id, audience: l.audience });
  }
  const held = parse<Held | null>(s.held, null);
  if (!held) return;
  for (const id of held.runs) {
    const run = readRun(tx.sql, id);
    const schedule = run && readSchedule(tx.sql, run.schedule_id);
    if (run?.status === "failed" && schedule && !gone) runAgain(tx, schedule, run);
  }
  if (held.ns.length > 0) tx.wakeWith(s.id, held.ns, tx.now);
}

/** Every thread still held, also one whose schedules were paused before threads had the state. */
const heldThreads = (sql: Sql): string[] =>
  sql
    .exec<{ id: string }>(
      `SELECT id FROM session WHERE done_at IS NULL AND (held IS NOT NULL
         OR id IN (SELECT session_id FROM schedule WHERE status = 'paused' AND status_reason = 'unattended'))`,
    )
    .map((s) => s.id);

export function releaseHeld(tx: Tx): void {
  for (const id of heldThreads(tx.sql)) release(tx, id);
}
