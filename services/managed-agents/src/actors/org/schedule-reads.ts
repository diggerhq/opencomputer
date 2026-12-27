// The API's reads of schedules and their runs (design 027 8.3). Who reads a thread reads them.

import { byOf, type Principal } from "../../auth/principal.js";
import type { RunStatus, Schedule, ScheduleRun, ScheduleStatus } from "../../api-objects/schedule.js";
import { cursor } from "../../durable/cursor.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import type { RunsQuery, SchedulesQuery } from "./contract.js";
import { readSession } from "./records.js";
import { readRun, readSchedule, runObject, scheduleObject, type RunRec, type ScheduleRec } from "./schedule-rows.js";
import { refusal } from "./sessions.js";
import { seesSession } from "./who-may.js";

const STATUSES: ScheduleStatus[] = ["active", "paused", "ended"];
const RUN_STATUSES: RunStatus[] = ["pending", "running", "quiet", "reported", "failed", "skipped", "missed"];
/** After every time: a schedule with no next one is last. */
const NEVER = Number.MAX_SAFE_INTEGER;

const invalid = (field: string, message: string): Refusal => refusal("invalid_request", 400, message, { field });
const badCursor = (): Refusal => refusal("invalid_cursor", 400, "The cursor is not valid for this list.");
const limitOf = (limit: number | undefined): number | null => (limit === undefined ? 50 : Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : null);
const marks = (values: unknown[]): string => values.map(() => "?").join(",");

/** Whether a run's turn is still to be sent: also one whose schedule was deleted, as its thread was kept and waits for its first words. */
export const runPending = (sql: Sql, id: string): boolean => (readRun(sql, id)?.status ?? "pending") === "pending";

/** A thread `p` reads, or the refusal. */
function threadFor(sql: Sql, p: Principal, id: string): Refusal | null {
  const s = readSession(sql, id);
  return s && seesSession(sql, p, s) ? null : refusal("session_not_found", 404, "No such session.");
}

function scheduleFor(sql: Sql, p: Principal, sessionId: string, id: string): ScheduleRec | Refusal {
  const no = threadFor(sql, p, sessionId);
  if (no) return no;
  const s = readSchedule(sql, id);
  return s?.session_id === sessionId ? s : refusal("schedule_not_found", 404, "No such schedule.");
}

/** Schedules, the next to run first: a thread's, or every one of the threads `p` reads. Ended ones only when asked for. */
export function listSchedules(sql: Sql, p: Principal, q: SchedulesQuery): Reply<{ schedules: Schedule[]; nextCursor: string | null }> {
  const limit = limitOf(q.limit);
  if (limit === null) return invalid("limit", "limit is 1 to 100.");
  const statuses = q.status?.length ? q.status : (["active", "paused"] as ScheduleStatus[]);
  if (statuses.some((s) => !STATUSES.includes(s))) return invalid("status", `status must be among ${STATUSES.join(", ")}.`);
  const where = [`l.status IN (${marks(statuses)})`];
  const args: unknown[] = [...statuses];
  if (q.session !== undefined) {
    const no = threadFor(sql, p, q.session);
    if (no) return no;
    where.push("l.session_id = ?");
    args.push(q.session);
  } else if (p.kind === "agent") {
    where.push("s.id IN (WITH RECURSIVE under(id) AS (SELECT ? UNION SELECT c.id FROM session c JOIN under ON c.parent_session = under.id) SELECT id FROM under)");
    args.push(p.session ?? "");
  } else if (p.kind !== "platform") {
    where.push("(s.audience = 'org' OR s.owner = ? OR EXISTS (SELECT 1 FROM json_each(s.writers) WHERE value = ?))");
    args.push(p.subject, byOf(p));
  }
  if (q.owner !== undefined && q.owner !== "anyone") {
    if (q.owner !== "me" && !/^usr_[0-9a-z]{1,64}$/.test(q.owner)) return invalid("owner", "owner is me, anyone or a member id.");
    where.push("s.owner = ?");
    args.push(q.owner === "me" ? p.subject : q.owner);
  }
  const filter = JSON.stringify([q.session ?? "", q.owner ?? "", [...statuses].sort()]);
  if (q.cursor) {
    const c = cursor.read("p", q.cursor);
    if (!c || c[2] !== filter || typeof c[0] !== "number" || typeof c[1] !== "string") return badCursor();
    where.push(`(COALESCE(l.next_at, ${NEVER}), l.id) > (?, ?)`);
    args.push(c[0], c[1]);
  }
  const rows = sql.exec<ScheduleRec>(`SELECT l.* FROM schedule l JOIN session s ON s.id = l.session_id WHERE ${where.join(" AND ")} ORDER BY COALESCE(l.next_at, ${NEVER}), l.id LIMIT ?`, ...args, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { ok: true, schedules: page.map((s) => scheduleObject(sql, s)), nextCursor: rows.length > limit && last ? cursor.encode("p", [last.next_at ?? NEVER, last.id, filter]) : null };
}

export function getSchedule(sql: Sql, p: Principal, sessionId: string, id: string): Reply<{ schedule: Schedule }> {
  const s = scheduleFor(sql, p, sessionId, id);
  return "ok" in s ? (s as Refusal) : { ok: true, schedule: scheduleObject(sql, s) };
}

/** A schedule's runs, newest first. */
export function listRuns(sql: Sql, p: Principal, sessionId: string, id: string, q: RunsQuery): Reply<{ runs: ScheduleRun[]; nextCursor: string | null }> {
  const s = scheduleFor(sql, p, sessionId, id);
  if ("ok" in s) return s as Refusal;
  const limit = limitOf(q.limit);
  if (limit === null) return invalid("limit", "limit is 1 to 100.");
  const statuses = q.status ?? [];
  if (statuses.some((x) => !RUN_STATUSES.includes(x))) return invalid("status", `status must be among ${RUN_STATUSES.join(", ")}.`);
  const where = ["schedule_id = ?"];
  const args: unknown[] = [s.id];
  if (statuses.length) {
    where.push(`status IN (${marks(statuses)})`);
    args.push(...statuses);
  }
  const filter = JSON.stringify([s.id, [...statuses].sort()]);
  if (q.cursor) {
    const c = cursor.read("p", q.cursor);
    if (!c || c[2] !== filter || typeof c[0] !== "number" || typeof c[1] !== "number") return badCursor();
    where.push("(created_at, rowid) < (?, ?)");
    args.push(c[0], c[1]);
  }
  // Runs claimed together (missed slots, then the one that runs) were made at one time: in the order they were made.
  const rows = sql.exec<RunRec & { n: number }>(`SELECT *, rowid AS n FROM schedule_run WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`, ...args, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { ok: true, runs: page.map((r) => runObject(r, s)), nextCursor: rows.length > limit && last ? cursor.encode("p", [last.created_at, last.n, filter]) : null };
}

export function getRun(sql: Sql, p: Principal, sessionId: string, id: string, runId: string): Reply<{ run: ScheduleRun }> {
  const s = scheduleFor(sql, p, sessionId, id);
  if ("ok" in s) return s as Refusal;
  const run = readRun(sql, runId);
  return run?.schedule_id === s.id ? { ok: true, run: runObject(run, s) } : refusal("run_not_found", 404, "No such run.");
}
