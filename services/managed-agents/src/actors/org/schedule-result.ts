// What became of a schedule's run (design 027 5.3, 5.4), decided from the rows and never by a model: when its turn ends, is
// refused, or never starts. And what follows from it: a quiet run's thread is Done, a failure is counted and said.

import type { RunStatus } from "../../api-objects/schedule.js";
import type { Summary } from "../session-log/contract.js";
import { SCHEDULE_FAILURES_MAX } from "./limits.js";
import { Changes } from "./mutations/changes.js";
import { markDone, reopenChain } from "./mutations/done.js";
import { chainOf, descendantsOf, readSession, type SessionRec } from "./records.js";
import { IS_PLATFORM_NEED } from "./needs.js";
import { clearNeed, raiseNeed } from "./schedule-need.js";
import { readRun, readSchedule, type RunRec, type ScheduleRec } from "./schedule-rows.js";
import { summaryOf, working } from "./summary.js";
import type { Tx } from "./tx.js";

export type RunError = { code: string; message: string };

/** `rule:quiet-run`: a run that raised nothing closes its own thread (5.3). */
export const QUIET_RULE = "rule:quiet-run";
/** Failures that say nothing of the schedule: a person stopped the run, or deleted its thread, or the thread takes no turns until a person is back (unattended.ts). */
const UNCOUNTED: ReadonlySet<string> = new Set(["cancelled", "deleted", "agent_turns"]);

/** Whether the thread's harness itself waits for the person: a secret, a connection, an approval. Read from its log's summary, as it has no need. */
const asks = (s: SessionRec | null, since = 0): boolean => s !== null && summaryOf(s).asks.some((a) => a.status === "open" && Date.parse(a.createdAt) >= since);

/** Whether the turn said something to the thread's people: they are told of it (028 4.4), so the run was not quiet. */
const spoke = (s: SessionRec | null, turnId: string | null): boolean => {
  const last = s && summaryOf(s).lastTurn;
  return !!last && last.id === turnId && last.status === "completed" && !last.silent && !!last.text;
};

const any = (tx: Tx, query: string, ...args: (string | number)[]): boolean => tx.sql.exec(`${query} LIMIT 1`, ...args).length > 0;

/** Its schedule's row shows its last run: stamped when that run changed. */
function shown(tx: Tx, run: Pick<RunRec, "id" | "schedule_id">): void {
  if (readSchedule(tx.sql, run.schedule_id)?.last_run === run.id) tx.stamp("schedule", run.schedule_id);
}

/** Pause a schedule by the platform, and say so: of one paused as `unattended`, its thread's one need does (unattended.ts), and a need of its own, of a run that failed, stays. */
export function pauseByPlatform(tx: Tx, s: ScheduleRec, reason: "failures" | "unattended" | "owner_gone", error: RunError | null = null): void {
  const ch = new Changes(tx, "platform");
  ch.set("schedule", s.id, { status: "paused", status_by: "platform", status_reason: reason });
  ch.op({ name: "schedule.change", args: { sid: s.session_id, scheduleId: s.id, status: "paused" }, sessionId: s.session_id, audience: s.audience });
  if (reason !== "unattended") raiseNeed(tx, readSchedule(tx.sql, s.id)!, error);
}

/** A run is over: its status, and what that means for its schedule. */
export function endRun(tx: Tx, run: RunRec, status: Extract<RunStatus, "quiet" | "reported" | "failed">, error: RunError | null = null): void {
  tx.sql.exec("UPDATE schedule_run SET status = ?, error = ?, ended_at = ? WHERE id = ?", status, error && JSON.stringify({ code: error.code, message: error.message.slice(0, 500) }), tx.now, run.id);
  shown(tx, run);
  const s = readSchedule(tx.sql, run.schedule_id);
  if (!s) return;
  if (status !== "failed") {
    if (s.failures > 0) tx.sql.exec("UPDATE schedule SET failures = 0 WHERE id = ?", s.id);
    // One paused stays said until it is resumed, whatever a run a person asked for meanwhile did.
    if (s.status !== "paused") clearNeed(tx, s, "platform");
    return;
  }
  if (UNCOUNTED.has(error!.code)) return;
  const failures = s.failures + 1;
  tx.sql.exec("UPDATE schedule SET failures = ? WHERE id = ?", failures, s.id);
  if (s.status === "active" && failures >= SCHEDULE_FAILURES_MAX) pauseByPlatform(tx, { ...s, failures }, "failures", error);
  // Paused already: its need says why, and a run asked for by hand that failed shows on its row.
  else if (s.status !== "paused") raiseNeed(tx, { ...s, failures }, error);
}

// ------------------------------------------------------------------ the turn taken in, or not

/** The run's turn is in its thread's log. */
export function runTaken(tx: Tx, runId: string): void {
  const run = readRun(tx.sql, runId);
  if (run?.status !== "pending") return;
  tx.sql.exec("UPDATE schedule_run SET status = 'running', started_at = ? WHERE id = ?", tx.now, run.id);
  shown(tx, run);
}

/** The run's turn was not taken in, and will not be. */
export function runNotTaken(tx: Tx, runId: string, error: RunError): void {
  const run = readRun(tx.sql, runId);
  if (run?.status !== "pending") return;
  endRun(tx, run, "failed", error);
  if (run.run_session !== null) closeRun(tx, run.run_session);
}

// ------------------------------------------------------------------ the turn ended

/** What the run raised (5.3): in doubt, it did. */
function raisedBy(tx: Tx, run: RunRec, s: Pick<ScheduleRec, "action">): boolean {
  const at = run.run_session!;
  if (s.action === "session") {
    return asks(readSession(tx.sql, at)) || descendantsOf(tx.sql, at).length > 0 || ["need", "note", "result"].some((table) => any(tx, `SELECT 1 FROM ${table} WHERE session_id = ?`, at));
  }
  // By time, as what the platform records of a pull request names no turn. The change an event run was started by has the run's own time.
  const since = run.created_at;
  return (
    spoke(readSession(tx.sql, at), run.turn_id) ||
    asks(readSession(tx.sql, at), since) ||
    any(tx, `SELECT 1 FROM need WHERE session_id = ? AND created_at >= ? AND NOT ${IS_PLATFORM_NEED}`, at, since) ||
    any(tx, "SELECT 1 FROM note WHERE session_id = ? AND created_at >= ?", at, since) ||
    any(tx, "SELECT 1 FROM result WHERE session_id = ? AND created_at >= ?", at, since) ||
    any(tx, "SELECT 1 FROM occurrence WHERE session_id = ? AND kind = 'result.changed' AND at > ?", at, since) ||
    any(tx, "SELECT 1 FROM session WHERE parent_session = ? AND created_at >= ? AND run_of IS NULL", at, since)
  );
}

/** A turn of a thread ended, or was refused: the run it was, if it was one, is over. */
export function turnOver(tx: Tx, turnId: string, kind: "completed" | "failed" | "cancelled" | "refused", error: RunError | null = null): void {
  const run = tx.sql.exec<RunRec>("SELECT * FROM schedule_run WHERE turn_id = ? AND status IN ('pending', 'running')", turnId)[0];
  if (!run || run.run_session === null) return;
  // Its log can say it ended before the call that sent it has answered.
  if (run.started_at === null && kind !== "refused") tx.sql.exec("UPDATE schedule_run SET started_at = ? WHERE id = ?", tx.now, run.id);
  const s = readSchedule(tx.sql, run.schedule_id);
  if (kind === "completed") endRun(tx, run, s && !raisedBy(tx, run, s) ? "quiet" : "reported");
  else if (kind === "cancelled") endRun(tx, run, "failed", { code: "cancelled", message: "It was stopped." });
  else if (kind === "failed") endRun(tx, run, "failed", { code: "turn_failed", message: error?.message || "Its turn failed." });
  else endRun(tx, run, "failed", error ?? { code: "forbidden", message: "Its turn was refused." });
}

/**
 * What a thread's log reported: the endings newly written, each of which may be a run's, then whether a quiet run's
 * thread can be closed. Asked at every report, not only at an ending: the log says a turn ended before it says the
 * thread is idle.
 */
export function turnsOver(tx: Tx, s: SessionRec, ended: { kind: string; turnId: string }[], summary: Summary): void {
  for (const o of ended) {
    const entry = o.kind === "turn.refused" ? summary.inbox.find((e) => e.id === o.turnId) : undefined;
    const refused = entry?.error ? { code: entry.error, message: entry.message || "Its turn was refused." } : null;
    const failed = o.kind === "turn.failed" && summary.lastTurn?.id === o.turnId ? (summary.lastTurn as { error?: RunError | null }).error : null;
    turnOver(tx, o.turnId, o.kind.slice(5) as "completed", refused ?? failed ?? null);
  }
  if (s.run_of === null) return;
  // It can ask after its turn is said to have ended.
  if (asks(s)) raised(tx, s.id);
  if (s.done_at === null) closeRun(tx, s.id);
}

/**
 * Mark a run's thread Done if nobody is to look at it: the run was quiet, or its turn never began. Not while it is
 * working, nor once a person wrote in it: it is an ordinary thread from then on. Not when it was made a bot. Nor twice: one opened again stays open.
 */
function closeRun(tx: Tx, sessionId: string): void {
  const s = readSession(tx.sql, sessionId);
  const run = s && readRun(tx.sql, s.run_of);
  if (!s || !run || s.done_at !== null || s.brought_back_at !== null || s.bot === 1) return;
  const empty = run.status === "failed" && run.started_at === null;
  if (run.status !== "quiet" && !empty) return;
  // Its first turn never came: its status is still `starting`, and there is nothing to wait for.
  if (!empty && working(summaryOf(s))) return;
  if (any(tx, "SELECT 1 FROM occurrence WHERE session_id = ? AND (kind = 'thread.done' OR (kind = 'message.received' AND by LIKE 'user:%'))", s.id)) return;
  const ch = new Changes(tx, QUIET_RULE);
  markDone(ch, s, empty ? "did not start" : "nothing to report");
  tx.occurFor("thread.done", s, QUIET_RULE);
  ch.op({ name: "thread.done", args: { sid: s.id, outcome: null }, sessionId: s.id, audience: s.audience });
}

/**
 * Something was raised in a thread: a need, an ask, a note, a result, a thread under it. In a quiet run's, or under one, the run
 * reported after all: its thread is open again, and the thread above hears of it.
 */
export function raised(tx: Tx, sessionId: string): void {
  const at = readSession(tx.sql, sessionId);
  if (!at) return;
  for (const s of chainOf(tx.sql, at)) {
    const run = readRun(tx.sql, s.run_of);
    if (run?.status !== "quiet") continue;
    tx.sql.exec("UPDATE schedule_run SET status = 'reported' WHERE id = ?", run.id);
    shown(tx, run);
    if (s.done_at !== null && s.done_by === QUIET_RULE) {
      const ch = new Changes(tx, QUIET_RULE);
      reopenChain(ch, s);
      ch.op({ name: "thread.reopen", args: { sid: s.id }, sessionId: s.id, audience: s.audience });
    }
    tx.wake(s.id);
  }
}
