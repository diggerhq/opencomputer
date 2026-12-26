// What a thread's log answers about turns nobody asked for, and what follows for its schedules (design 027 5.1, 5.2).

import type { AcceptResult } from "../session-log/contract.js";
import { brake, pauseByPlatform, runNotTaken, runTaken } from "./schedule-result.js";
import type { ScheduleRec } from "./schedule-rows.js";
import type { Tx } from "./tx.js";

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
  const refused = REFUSED[result.code];
  if (!refused) throw new Error(result.code);
  runNotTaken(tx, runId, refused);
}

/** The thread takes no more turns until a person writes in it: whether schedules were what filled it, and are now paused. */
export const unattended = (tx: Tx, sessionId: string): boolean => brake(tx, sessionId);

/** A person left the organization: nothing runs as them until they are back (sessions.ts `seen`). */
export function ownerGone(tx: Tx, member: string): void {
  tx.sql.exec("INSERT OR IGNORE INTO departed (member, at) VALUES (?, ?)", member, tx.now);
  for (const s of tx.sql.exec<ScheduleRec>("SELECT l.* FROM schedule l JOIN session s ON s.id = l.session_id WHERE s.owner = ? AND l.status = 'active'", member)) {
    pauseByPlatform(tx, s, "owner_gone");
  }
}
