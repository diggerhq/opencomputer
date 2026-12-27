// A thread that ran its fill of turns with no word from a person (design 028 5.6): its log takes no more of them, so its
// schedules pause, the wakes for what the threads under it reported are held, and one need says so. A person in the
// thread, or their Resume, sets all of it going again.
//
// `session.held` is that state: null, or the occurrences whose wakes wait (often none).

import type { Sql } from "../../durable/sql.js";
import { owed } from "../../durable/outbox.js";
import { Changes } from "./mutations/changes.js";
import { closeNeed, platformNeed, readNeed, settle } from "./needs.js";
import { parse } from "./parse-json.js";
import { readSession } from "./records.js";
import { RESUME } from "./schedule-need.js";
import { pauseByPlatform } from "./schedule-result.js";
import { liveSchedules, needOfThread, ownerLeft, readSchedule } from "./schedule-rows.js";
import type { Tx } from "./tx.js";

const WHAT = "Paused, as it kept working here with no word from you. Its schedules and the reports of the threads under it wait until you resume it or write here.";

const attendedKey = (sessionId: string): string => `attended:${sessionId}`;

/** Whether the thread's log has yet to hear that a person attends: a refusal of its meanwhile says nothing. */
export const attendedOwed = (sql: Sql, sessionId: string): boolean => owed.has(sql, attendedKey(sessionId));

/** The thread takes no more turns until a person is back; `ns` are the occurrences whose wake it did not take. Its need is raised once, at the first refusal. */
export function hold(tx: Tx, sessionId: string, ns: readonly number[] = []): void {
  const s = readSession(tx.sql, sessionId);
  if (!s || s.done_at !== null) return;
  const held = [...new Set([...parse<number[]>(s.held, []), ...ns])];
  tx.sql.exec("UPDATE session SET held = ? WHERE id = ?", JSON.stringify(held), s.id);
  for (const l of liveSchedules(tx.sql, s.id)) if (l.status === "active") pauseByPlatform(tx, l, "unattended");
  if (s.held === null) platformNeed(tx, { id: needOfThread(s.id), session: s, what: WHAT, options: [{ label: RESUME }] });
}

/** Set going what `hold` stopped, as `by` is there: its schedules, its held wakes as one, and its need closed. */
export function lift(tx: Tx, sessionId: string, by: string, via: "choice" | "reply"): void {
  const s = readSession(tx.sql, sessionId);
  if (!s) return;
  if (s.held !== null) {
    tx.sql.exec("UPDATE session SET held = NULL WHERE id = ?", s.id);
    const ns = parse<number[]>(s.held, []);
    if (ns.length > 0) tx.wakeWith(s.id, ns, tx.now);
    const need = readNeed(tx.sql, needOfThread(s.id));
    if (need?.state === "open") {
      closeNeed(tx, need, "answered", by, { via });
      settle(tx, s.id);
    }
  }
  if (ownerLeft(tx.sql, s.id)) return;
  for (const { id } of liveSchedules(tx.sql, s.id)) {
    // Read again: resuming one attends to the thread, which resumes the others (`scheduleChanged`).
    const l = readSchedule(tx.sql, id)!;
    if (l.status !== "paused" || l.status_reason !== "unattended") continue;
    const ch = new Changes(tx, by);
    ch.set("schedule", l.id, { status: "active", status_by: by, status_reason: null });
    ch.op({ name: "schedule.change", args: { sid: s.id, scheduleId: l.id, status: "active" }, sessionId: s.id, audience: l.audience });
  }
}

/** A person attends to what runs in the thread without writing in it: its log counts from none again, and what was held goes on. */
export function attend(tx: Tx, sessionId: string, by: string): void {
  const key = attendedKey(sessionId);
  tx.owe({ group: key, key, call: "SessionLog.attended", body: { sessionId } });
  lift(tx, sessionId, by, "choice");
}
