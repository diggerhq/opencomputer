// The one need the platform raises about a schedule (design 027 5.4): it failed, or was paused, and the person is to know.
//
// Its id is the schedule's (`needOfSchedule`), so it is updated in place. No reply closes it, and no agent: pressing one
// of its choices does what it says (mutations/need.ts), and it closes when the schedule runs without failing, is
// resumed or ends.

import { closeNeed, readNeed, settle } from "./needs.js";
import { readSession } from "./records.js";
import { needOfSchedule, type ScheduleRec } from "./schedule-rows.js";
import type { Tx } from "./tx.js";

export const RESUME = "Resume";
export const STOP = "Stop it";

/** An instruction's first line, short enough to name its schedule by. */
export function shortOf(input: string): string {
  const line = input.trim().split("\n")[0]!;
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

function said(s: ScheduleRec, error: { code: string; message: string } | null): string {
  const name = `"${shortOf(s.input)}"`;
  const why = error ? ` ${error.message.charAt(0).toUpperCase()}${error.message.slice(1, 200)}` : "";
  if (s.status === "paused") {
    if (s.status_reason === "failures") return `Paused after ${s.failures} failed runs in a row: ${name}.${why}`;
    if (s.status_reason === "unattended") return `Paused, as it kept reporting here without a word from you: ${name}.`;
    if (s.status_reason === "owner_gone") return `Paused, as this thread's owner left the organization: ${name}.`;
  }
  return `The last run failed: ${name}.${why}`;
}

/** Open it, or say in it what is so now. */
export function raiseNeed(tx: Tx, s: ScheduleRec, error: { code: string; message: string } | null): void {
  const session = readSession(tx.sql, s.session_id);
  if (!session) return;
  const options = s.status === "ended" ? null : [...(s.status === "paused" && s.status_reason !== "owner_gone" ? [{ label: RESUME }] : []), { label: STOP }];
  const at = tx.anchorFor(s.session_id);
  tx.sql.exec(
    `INSERT INTO need (id, session_id, what, options, recommend, holds, state, at_seq, at_call, turn_id, created_at, version, audience)
     VALUES (?, ?, ?, ?, NULL, NULL, 'open', ?, NULL, NULL, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET what = excluded.what, options = excluded.options, state = 'open', answer = NULL, answered_by = NULL, answered_at = NULL,
       at_seq = excluded.at_seq, created_at = excluded.created_at, version = excluded.version`,
    needOfSchedule(s.id),
    s.session_id,
    said(s, error).slice(0, 500),
    options && JSON.stringify(options),
    at.seq,
    tx.now,
    tx.version(),
    session.audience,
  );
  settle(tx, s.session_id);
}

/** Close it, if it is open. */
export function clearNeed(tx: Tx, s: Pick<ScheduleRec, "id" | "session_id">, by: string): void {
  const need = readNeed(tx.sql, needOfSchedule(s.id));
  if (need?.state !== "open") return;
  closeNeed(tx, need, by.startsWith("user:") ? "answered" : "void", by, by.startsWith("user:") ? { via: "choice" } : null);
  settle(tx, s.session_id);
}
