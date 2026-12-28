// When a cron expression next names an instant: one reading of it, for every scheduler here.
//
// Daylight saving is the library's rule (croner 9): a local time that does not exist that day runs at the
// shifted time, one that occurs twice runs once, and an interval pattern follows the wall clock.

import { Cron } from "croner";

/** What is wrong with a schedule's expression or timezone, or null. Exactly five fields: no seconds, no `@daily`. */
export function cronProblem(cron: string, timezone: string): "cron" | "timezone" | null {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    return "timezone";
  }
  if (cron.trim().split(/\s+/).length !== 5) return "cron";
  try {
    new Cron(cron, { timezone, paused: true });
  } catch {
    return "cron";
  }
  return null;
}

/** The first instant after `after` the expression names, in `timezone`; null when it names none again. */
export function nextSlot(cron: string, timezone: string, after: Date): Date | null {
  return new Cron(cron, { timezone, paused: true }).nextRun(after);
}
