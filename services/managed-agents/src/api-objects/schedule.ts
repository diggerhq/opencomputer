// A thread's schedules and their runs, as the API and the feed say them (design 027 8.1).

import type { Actor } from "./objects.js";

export type PullEvent = "pull_request.merged" | "pull_request.closed";
/** When it runs: once at a time, at each instant an expression names, or once when a pull request of the thread is merged or closed. */
export type ScheduleWhen = { type: "at"; at: string } | { type: "cron"; cron: string; timezone: string } | { type: "event"; event: PullEvent; resultId: string };
/** `session`: each run is a new thread under the schedule's. `turn`: each run is a turn in the schedule's own thread. */
export type ScheduleAction = { type: "session" } | { type: "turn" };
export type ScheduleStatus = "active" | "paused" | "ended";
export type ScheduleReason = "failures" | "unattended" | "owner_gone" | "done" | "fired" | "passed" | "undone";
export type RunStatus = "pending" | "running" | "quiet" | "reported" | "failed" | "skipped" | "missed";

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  /** The schedule's thread; the run's own is `started.sessionId`. */
  sessionId: string;
  status: RunStatus;
  error: { code: string; message: string } | null;
  /** What it started; null when nothing was. `sessionId` null: that thread was deleted. */
  started: { sessionId: string | null; turnId: string } | null;
  /** The instant it was for; null for a run a person asked for, or an event's. */
  scheduledAt: string | null;
  manual: boolean;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface Schedule {
  id: string;
  sessionId: string;
  when: ScheduleWhen;
  action: ScheduleAction;
  /** The instruction, word for word. */
  input: string;
  overlap: "skip" | "allow";
  endsAt: string | null;
  status: ScheduleStatus;
  statusBy: Actor | null;
  statusReason: ScheduleReason | null;
  nextAt: string | null;
  lastRun: ScheduleRun | null;
  createdBy: Actor;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}
