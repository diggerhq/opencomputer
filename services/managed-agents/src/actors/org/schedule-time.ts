// When a schedule runs next (design 027 5.2). Pure: from the trigger and an instant.

import type { ScheduleWhen } from "../../api-objects/schedule.js";
import { nextSlot } from "../../cron.js";
import { SCHEDULE_GAP_MIN_MS } from "./limits.js";

/** The first instant after `after` this trigger names, short of `endsAt`; null when there is none, which for an event is always. */
export function nextOf(when: ScheduleWhen, after: number, endsAt: number | null): number | null {
  if (when.type === "event") return null;
  const at = when.type === "at" ? Date.parse(when.at) : (nextSlot(when.cron, when.timezone, new Date(after))?.getTime() ?? null);
  return at === null || at <= after || (endsAt !== null && at >= endsAt) ? null : at;
}

/** Whether two of its next slots are closer than SCHEDULE_GAP_MIN_MS. */
export function tooFrequent(when: ScheduleWhen, now: number): boolean {
  if (when.type !== "cron") return false;
  let last = nextOf(when, now, null);
  for (let i = 1; i < 5 && last !== null; i++) {
    const next = nextOf(when, last, null);
    if (next !== null && next - last < SCHEDULE_GAP_MIN_MS) return true;
    last = next;
  }
  return false;
}
