// What a thread's log answers to a run's turn, and what becomes of schedules whose owner left (design 027 5.1, 5.2).

import type { AcceptResult } from "../session-log/contract.js";
import { pauseByPlatform, runNotTaken, runTaken } from "./schedule-result.js";
import { readRun, readSchedule, whenOf, type ScheduleRec } from "./schedule-rows.js";
import type { Tx } from "./tx.js";
import { hold, isOver } from "./unattended.js";

/** Why a run's turn was refused for good, by the log's code. Any other refusal is tried again. */
const REFUSED: Record<string, { code: string; message: string }> = {
  agent_turns: { code: "agent_turns", message: "Its thread ran many turns with nobody writing in it." },
  not_found: { code: "session_not_found", message: "Its thread is gone." },
  forbidden: { code: "forbidden", message: "Its thread refused the turn." },
  idempotency_conflict: { code: "internal", message: "Its turn could not be sent." },
};

/** The log's answer to a run's turn. Throws where the call is to be tried again. */
export function runAccepted(tx: Tx, runId: string, result: AcceptResult): void {
  if (result.ok) return runTaken(tx, runId);
  const refused = result.code === "agent_turns" && isOver(result.until, tx.now) ? undefined : REFUSED[result.code];
  if (!refused) throw new Error(result.code);
  const run = readRun(tx.sql, runId);
  runNotTaken(tx, runId, refused);
  const s = run && readSchedule(tx.sql, run.schedule_id);
  if (!s || result.code !== "agent_turns") return;
  // One with a single time has no later slot to wait for: this run is kept for when the thread goes on.
  const kept = run.manual === 0 && whenOf(s).type !== "cron";
  hold(tx, s.session_id, { ...(kept ? { run: run.id } : {}), until: result.until ?? null });
}

/** A person left the organization: nothing runs as them until they are back (sessions.ts `seen`). */
export function ownerGone(tx: Tx, member: string): void {
  tx.sql.exec("INSERT OR IGNORE INTO departed (member, at) VALUES (?, ?)", member, tx.now);
  for (const s of tx.sql.exec<ScheduleRec>("SELECT l.* FROM schedule l JOIN session s ON s.id = l.session_id WHERE s.owner = ? AND l.status = 'active'", member)) {
    pauseByPlatform(tx, s, "owner_gone");
  }
}
