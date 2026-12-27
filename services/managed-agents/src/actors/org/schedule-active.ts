// What follows when a schedule's definition or status changes (design 027 5.2, 6), whoever changed it: a person, an agent,
// a Done, an Undo or the platform. `Changes` calls it for every such write, so there is one way a schedule becomes active.

import type { ScheduleWhen } from "../../api-objects/schedule.js";
import type { Sql } from "../../durable/sql.js";
import { alarms } from "../../durable/alarms.js";
import { RUN_MAX_MS, RUN_PENDING_MAX_MS } from "./limits.js";
import type { Changes } from "./mutations/changes.js";
import { clearNeed } from "./schedule-need.js";
import { readSession } from "./records.js";
import { readSchedule, whenOf, type ScheduleRec } from "./schedule-rows.js";
import { nextOf } from "./schedule-time.js";
import { attend } from "./unattended.js";

/** Org's alarm purpose: a schedule is due, or a run has gone on too long. */
export const SCHEDULE_DUE = "schedule:due";

/** Set the alarm for the next thing schedules need; not before `from`. */
export function armSchedules(sql: Sql, from = 0): void {
  const min = (query: string): number | null => sql.exec<{ at: number | null }>(query)[0]?.at ?? null;
  const next = min("SELECT MIN(next_at) AS at FROM schedule WHERE status = 'active'");
  const pending = min("SELECT MIN(created_at) AS at FROM schedule_run WHERE status = 'pending'");
  const running = min("SELECT MIN(started_at) AS at FROM schedule_run WHERE status = 'running'");
  const due = [next, pending === null ? null : pending + RUN_PENDING_MAX_MS, running === null ? null : running + RUN_MAX_MS].filter((at): at is number => at !== null);
  if (due.length > 0) alarms.set(sql, SCHEDULE_DUE, Math.max(from, Math.min(...due)));
}

/** Whether what an event trigger waits for came while nothing waited, or cannot come: its pull request was merged, or is gone. */
function happened(sql: Sql, when: Extract<ScheduleWhen, { type: "event" }>): boolean {
  const pr = sql.exec<{ state: string | null }>("SELECT state FROM result WHERE id = ?", when.resultId)[0];
  return !pr || pr.state === "merged" || (pr.state === "closed" && when.event === "pull_request.closed");
}

/** The one time of a schedule that came while its thread was held (unattended.ts), which is due now; null when it did not come, or for one that repeats. */
function heldBack(sql: Sql, when: ScheduleWhen, now: number, endsAt: number | null): number | null {
  if (when.type === "at") return nextOf(when, Date.parse(when.at) - 1, endsAt);
  if (when.type !== "event" || (endsAt !== null && endsAt <= now)) return null;
  const pr = sql.exec<{ state: string | null }>("SELECT state FROM result WHERE id = ?", when.resultId)[0];
  return pr && `pull_request.${pr.state}` === when.event ? now : null;
}

/** Its definition or status was written: `was` is the row before. */
export function scheduleChanged(ch: Changes, id: string, was: Pick<ScheduleRec, "status" | "status_reason" | "when_json" | "ends_at" | "action">): void {
  const { sql, now } = ch.tx;
  const s = readSchedule(sql, id)!;
  const became = s.status !== was.status;
  const held = became && was.status_reason === "unattended";
  // The platform letting it go on after a pause that was not about it (unattended.ts): what was wrong with it still is.
  const same = held && ch.by === "platform";
  sql.exec("UPDATE schedule SET updated_at = ?, ended_at = ? WHERE id = ?", now, s.status === "ended" ? (s.ended_at ?? now) : null, id);
  if (s.action === "session" && was.action !== "session") ch.tx.thing(s.session_id);
  if (s.status === "active" && (became || s.when_json !== was.when_json || s.ends_at !== was.ends_at)) {
    // An Undo can bring one back to a thread that was marked Done since, where nothing runs (5.7).
    if (readSession(sql, s.session_id)?.done_at != null) {
      ch.set("schedule", id, { status: "ended", status_by: "platform", status_reason: "done" });
      return;
    }
    const when = whenOf(s);
    // From now: slots that passed while it was not active are not caught up, but one that has a single time keeps it.
    const next = nextOf(when, now, s.ends_at) ?? (held ? heldBack(sql, when, now, s.ends_at) : null);
    if (next === null && (when.type !== "event" || happened(sql, when) || (s.ends_at !== null && s.ends_at <= now))) {
      ch.set("schedule", id, { status: "ended", status_by: "platform", status_reason: "passed" });
      return;
    }
    sql.exec("UPDATE schedule SET next_at = ?, failures = CASE WHEN ? THEN 0 ELSE failures END WHERE id = ?", next, (became && !same) || s.when_json !== was.when_json ? 1 : 0, id);
    armSchedules(sql);
  } else if (became && s.status !== "active") {
    sql.exec("UPDATE schedule SET next_at = NULL WHERE id = ?", id);
  }
  if (became && s.status !== "paused" && !(same && s.status === "active")) clearNeed(ch.tx, s, ch.by);
  // A person resuming what runs in a thread is a person attending to it (design 028 5.6), whatever it was paused for.
  if (became && s.status === "active" && ch.by.startsWith("user:")) attend(ch.tx, s.session_id, ch.by);
}
