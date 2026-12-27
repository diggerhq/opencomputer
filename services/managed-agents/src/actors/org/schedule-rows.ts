// The rows of schedules and their runs (design 027 7), and the objects made of them.

import type { Actor } from "../../api-objects/objects.js";
import type { RunStatus, Schedule, ScheduleReason, ScheduleRun, ScheduleStatus, ScheduleWhen } from "../../api-objects/schedule.js";
import type { Sql } from "../../durable/sql.js";
import { SYSTEM_ACTOR } from "../../api-objects/system-actor.js";
import type { Row } from "./contract.js";
import { iso, isoOrNull } from "./iso.js";
import { parse } from "./parse-json.js";
import type { Raw } from "./records.js";

export interface ScheduleRec extends Raw {
  id: string;
  session_id: string;
  when_json: string;
  action: "session" | "turn";
  input: string;
  overlap: "skip" | "allow";
  ends_at: number | null;
  status: ScheduleStatus;
  status_by: string | null;
  status_reason: ScheduleReason | null;
  ended_at: number | null;
  /** Whether a person last changed what it is, or paused it: an agent then may not change it, or resume it. */
  user_set: number;
  next_at: number | null;
  /** Counted failures since a run last ended without one. */
  failures: number;
  /** The run its row shows: the last that was to run, not a slot that was skipped or missed. */
  last_run: string | null;
  created_by: string;
  at_seq: number;
  at_call: string | null;
  turn_id: string | null;
  created_at: number;
  updated_at: number;
}

export type RunRec = {
  id: string;
  schedule_id: string;
  slot_at: number | null;
  manual: number;
  status: RunStatus;
  error: string | null;
  /** The thread its turn is in: its own for `session`, the schedule's for `turn`; null when that was deleted. */
  run_session: string | null;
  turn_id: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
};

/** The step that adds them. Each part only when missing, so `completeFolded` may run it too. */
export function scheduleTables(sql: Sql): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS schedule (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, when_json TEXT NOT NULL, action TEXT NOT NULL,
    input TEXT NOT NULL, overlap TEXT NOT NULL DEFAULT 'skip', ends_at INTEGER, status TEXT NOT NULL, status_by TEXT, status_reason TEXT,
    ended_at INTEGER, user_set INTEGER NOT NULL DEFAULT 0, next_at INTEGER, failures INTEGER NOT NULL DEFAULT 0, last_run TEXT,
    created_by TEXT NOT NULL, at_seq INTEGER NOT NULL, at_call TEXT, turn_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL, audience TEXT NOT NULL)`);
  sql.exec("CREATE INDEX IF NOT EXISTS schedule_due ON schedule (next_at) WHERE status = 'active'");
  sql.exec("CREATE INDEX IF NOT EXISTS schedule_session ON schedule (session_id, status)");
  sql.exec("CREATE INDEX IF NOT EXISTS schedule_feed ON schedule (version, audience)");
  sql.exec(`CREATE TABLE IF NOT EXISTS schedule_run (id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, slot_at INTEGER, manual INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL, error TEXT, run_session TEXT, turn_id TEXT, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER,
    UNIQUE (schedule_id, slot_at))`);
  sql.exec("CREATE INDEX IF NOT EXISTS schedule_run_recent ON schedule_run (schedule_id, created_at)");
  sql.exec("CREATE INDEX IF NOT EXISTS schedule_run_open ON schedule_run (status) WHERE status IN ('pending', 'running')");
  sql.exec("CREATE INDEX IF NOT EXISTS schedule_run_turn ON schedule_run (turn_id) WHERE status IN ('pending', 'running', 'quiet')");
  sql.exec("CREATE TABLE IF NOT EXISTS departed (member TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  if (!sql.exec<{ name: string }>("PRAGMA table_info(session)").some((column) => column.name === "run_of")) sql.exec("ALTER TABLE session ADD COLUMN run_of TEXT");
}

export const readSchedule = (sql: Sql, id: string): ScheduleRec | null => sql.exec<ScheduleRec>("SELECT * FROM schedule WHERE id = ?", id)[0] ?? null;
export const readRun = (sql: Sql, id: string | null): RunRec | null => (id === null ? null : (sql.exec<RunRec>("SELECT * FROM schedule_run WHERE id = ?", id)[0] ?? null));
export const whenOf = (s: Pick<ScheduleRec, "when_json">): ScheduleWhen => JSON.parse(s.when_json) as ScheduleWhen;

/** SQL: whether the thread `id` (an expression) has a schedule still to run or paused: it is standing, and does not age (`hasLiveSchedule` of derive.ts). */
export const HAS_LIVE_SCHEDULE = (id: string): string => `EXISTS (SELECT 1 FROM schedule l WHERE l.session_id = ${id} AND l.status != 'ended')`;
/** Whether a thread's owner left the organization: nothing runs as them any more (`departed`, until they are seen again). */
export const ownerLeft = (sql: Sql, sessionId: string): boolean => sql.exec("SELECT 1 FROM departed d JOIN session s ON s.owner = d.member WHERE s.id = ?", sessionId).length > 0;
/** A thread's schedules that are not ended, oldest first. */
export const liveSchedules = (sql: Sql, sessionId: string): ScheduleRec[] =>
  sql.exec<ScheduleRec>("SELECT * FROM schedule WHERE session_id = ? AND status != 'ended' ORDER BY created_at, id", sessionId);

/** The one need the platform raises about a schedule has the schedule's own id for its suffix, so there is never a second. */
export const needOfSchedule = (id: string): string => `nd_${id.slice(4)}`;
export const scheduleOfNeed = (sql: Sql, needId: string): ScheduleRec | null => readSchedule(sql, `sch_${needId.slice(3)}`);
/** And the one about a thread that ran its fill of turns with nobody in it (unattended.ts), the thread's. */
export const needOfThread = (id: string): string => `nd_${id.slice(3)}`;
/** SQL: whether a `need` row is one of those: the platform's own, which the agent did not raise and does not hear of. A schedule's is one until the schedule has ended: then there is nothing left to press, and it closes as any need does. */
export const IS_PLATFORM_NEED = "(need.id = 'nd_' || substr(need.session_id, 4) OR EXISTS (SELECT 1 FROM schedule WHERE schedule.id = 'sch_' || substr(need.id, 4) AND schedule.status != 'ended'))";

/** Who a stored `by` names, as the API says it. */
function actorOf(sql: Sql, by: string): Actor {
  if (by.startsWith("agent:")) return { id: by.slice(6), name: null, via: "agent", client: null } as Actor;
  if (!by.startsWith("user:")) return SYSTEM_ACTOR;
  const id = by.slice(5);
  const name = sql.exec<{ owner_name: string | null }>("SELECT owner_name FROM session WHERE owner = ? AND owner_name IS NOT NULL LIMIT 1", id)[0]?.owner_name ?? null;
  return { id, name, via: "app", client: null } as Actor;
}

export function runObject(run: RunRec, s: Pick<ScheduleRec, "session_id" | "action">): ScheduleRun {
  // A turn that was never taken in started nothing; a run thread was made whatever became of its turn.
  const began = run.turn_id !== null && (s.action === "session" || run.started_at !== null || run.ended_at === null);
  return {
    id: run.id,
    scheduleId: run.schedule_id,
    sessionId: s.session_id,
    status: run.status,
    error: parse<ScheduleRun["error"]>(run.error, null),
    started: began ? { sessionId: run.run_session, turnId: run.turn_id! } : null,
    scheduledAt: isoOrNull(run.slot_at),
    manual: run.manual === 1,
    createdAt: iso(run.created_at),
    startedAt: isoOrNull(run.started_at),
    endedAt: isoOrNull(run.ended_at),
  };
}

export function scheduleObject(sql: Sql, s: ScheduleRec): Schedule {
  const last = readRun(sql, s.last_run);
  return {
    id: s.id,
    sessionId: s.session_id,
    when: whenOf(s),
    action: { type: s.action },
    input: s.input,
    overlap: s.overlap,
    endsAt: isoOrNull(s.ends_at),
    status: s.status,
    statusBy: s.status_by === null ? null : actorOf(sql, s.status_by),
    statusReason: s.status_reason,
    nextAt: s.status === "active" ? isoOrNull(s.next_at) : null,
    lastRun: last ? runObject(last, s) : null,
    createdBy: actorOf(sql, s.created_by),
    createdAt: iso(s.created_at),
    updatedAt: iso(s.updated_at),
    endedAt: isoOrNull(s.ended_at),
  };
}

/** A schedule as the overview says it (`list_work`): enough to tell it from another, its instruction by its opening. */
export const scheduleLine = (sql: Sql, s: ScheduleRec) => ({
  id: s.id,
  when: whenOf(s),
  status: s.status,
  nextAt: s.status === "active" ? isoOrNull(s.next_at) : null,
  lastRun: readRun(sql, s.last_run)?.status ?? null,
  input: s.input.slice(0, 120),
});

/** The feed's row: the object, with what every row has. */
export const scheduleRow = (sql: Sql, s: ScheduleRec): Row & { audience: string } => ({ kind: "schedule", version: s.version, audience: s.audience, ...scheduleObject(sql, s) });

/** The schedule and run a thread is a run of, or null for any other thread. */
export function runOf(sql: Sql, runId: string | null): { scheduleId: string; runId: string } | null {
  const run = readRun(sql, runId);
  return run ? { scheduleId: run.schedule_id, runId: run.id } : null;
}

/** The thread whose schedule a run thread is a run of, or null for any other thread. */
export function scheduledThread(sql: Sql, runId: string | null): string | null {
  const run = readRun(sql, runId);
  return run ? (readSchedule(sql, run.schedule_id)?.session_id ?? null) : null;
}
