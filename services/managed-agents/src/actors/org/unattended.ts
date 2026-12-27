// A thread that ran its fill of turns with no word from a person (design 028 5.6): its log takes no more of them, so its
// schedules pause, the wakes for what the threads under it reported are held, and one need says so. A person in the
// thread, or their Resume, sets all of it going again; the day's own bound ends with the day.
//
// `session.held` is that state, and the only one: the need is open exactly while it is set, and both change here (and
// with the thread's Done, whose Undo brings both back). `session.lifts` counts how often it was let go, so that a refusal
// which set out before a person came does not hold the thread again after it.

import { alarms } from "../../durable/alarms.js";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { Changes } from "./mutations/changes.js";
import { closeNeed, needOfThread, platformNeed, readNeed, settle } from "./needs.js";
import { parse } from "./parse-json.js";
import { readSession, type SessionRec } from "./records.js";
import { RESUME } from "./schedule-need.js";
import { pauseByPlatform } from "./schedule-result.js";
import { liveSchedules, ownerLeft, readRun, readSchedule } from "./schedule-rows.js";
import { runAgain } from "./schedules.js";
import type { Tx } from "./tx.js";
import { firstOfEach } from "./work.js";

/** What waits: the first ending of each thread under it that it has not heard of, and the runs whose one time came meanwhile; and until when, null for a person. */
type Held = { ns: number[]; runs: string[]; until: number | null };
/** What the thread did not take: the occurrences a wake was for, or a run. `until`, as its log said it: when it takes turns again of itself, null for never; absent when its log was not asked. */
export type NotTaken = { ns?: readonly number[]; run?: string; until?: number | null };

/** Org's alarm purpose: a day's bound ended. */
export const HELD_DUE = "held:due";

const WAITS = "Its schedules and the reports of the threads under it wait until";
const WHAT = `Paused, as it kept working here with no word from you. ${WAITS} you resume it or write here.`;
const WHAT_TODAY = `Paused for today, as it did a day's fill of work here with no word from you. ${WAITS} midnight UTC, or until you resume it or write here.`;

const attendedKey = (sessionId: string): string => `attended:${sessionId}`;

/** Whether the thread's log has yet to hear that a person attends: a refusal of its meanwhile says nothing. */
export const attendedOwed = (sql: Sql, sessionId: string): boolean => owed.has(sql, attendedKey(sessionId));

/** How often the thread was let go: read before its log is asked, and compared when it has answered. */
export const liftsOf = (sql: Sql, sessionId: string): number => readSession(sql, sessionId)?.lifts ?? 0;

/** Whether what a log said it waits for is over by Org's clock, which can be ahead of it: held for that, the thread would be let go at once, and refused again. What was refused is tried again instead. */
export const isOver = (until: number | null | undefined, now: number): boolean => until != null && until <= now;

/** The thread takes no more turns for now. Said once, and again only when what it waits for changed, or when what said it is not open: a version from before this state closes it as any other need. */
export function hold(tx: Tx, sessionId: string, not: NotTaken = {}): void {
  const s = readSession(tx.sql, sessionId);
  if (!s || s.done_at !== null) return;
  const was = parse<Held | null>(s.held, null);
  const said = not.until === undefined ? (was?.until ?? null) : not.until;
  const until = was?.until === null || said === null ? null : Math.max(was?.until ?? 0, said);
  const held: Held = {
    ns: firstOfEach(tx.sql, [...(was?.ns ?? []), ...(not.ns ?? [])]),
    runs: [...new Set([...(was?.runs ?? []), ...(not.run === undefined ? [] : [not.run])])],
    until,
  };
  tx.sql.exec("UPDATE session SET held = ? WHERE id = ?", JSON.stringify(held), s.id);
  if (until !== null) alarms.set(tx.sql, HELD_DUE, until);
  for (const l of liveSchedules(tx.sql, s.id)) if (l.status === "active") pauseByPlatform(tx, l, "unattended");
  if (was === null || (was.until === null) !== (until === null) || readNeed(tx.sql, needOfThread(s.id))?.state !== "open") {
    platformNeed(tx, { id: needOfThread(s.id), session: s, what: until === null ? WHAT : WHAT_TODAY, options: [{ label: RESUME }] });
  }
}

/** Set going what `hold` stopped: its need closed, its schedules, the runs that waited, and its held wakes as one. `who` is the person who is there; null when the day ended. */
export function lift(tx: Tx, sessionId: string, who: { by: string; via: "choice" | "reply" } | null): void {
  const s = readSession(tx.sql, sessionId);
  if (!s) return;
  tx.sql.exec("UPDATE session SET held = NULL, lifts = lifts + 1 WHERE id = ?", s.id);
  const need = readNeed(tx.sql, needOfThread(s.id));
  if (need?.state === "open") {
    if (who) closeNeed(tx, need, "answered", who.by, { via: who.via });
    else closeNeed(tx, need, "void", "platform");
    settle(tx, s.id);
  }
  resume(tx, s);
  const held = parse<Held | null>(s.held, null);
  if (!held) return;
  for (const id of held.runs) again(tx, id);
  if (held.ns.length > 0) tx.wakeWith(s.id, held.ns, tx.now);
}

/** The schedules the platform paused go on, by the platform. With their owner gone they stay paused, for that. */
function resume(tx: Tx, s: SessionRec): void {
  const gone = ownerLeft(tx.sql, s.id);
  for (const l of liveSchedules(tx.sql, s.id)) {
    if (l.status !== "paused" || l.status_reason !== "unattended") continue;
    if (gone) {
      pauseByPlatform(tx, l, "owner_gone");
      continue;
    }
    const ch = new Changes(tx, "platform");
    ch.set("schedule", l.id, { status: "active", status_by: "platform", status_reason: null });
    ch.op({ name: "schedule.change", args: { sid: s.id, scheduleId: l.id, status: "active" }, sessionId: s.id, audience: l.audience });
  }
}

/** A run that waited, whose schedule has no other: it runs now. */
function again(tx: Tx, runId: string): void {
  const run = readRun(tx.sql, runId);
  const s = run && readSchedule(tx.sql, run.schedule_id);
  if (run?.status === "failed" && s && !ownerLeft(tx.sql, s.session_id)) runAgain(tx, s, run);
}

/** A person attends to what runs in the thread without writing in it: its log counts from none again, and what was held goes on. */
export function attend(tx: Tx, sessionId: string, by: string): void {
  const key = attendedKey(sessionId);
  tx.owe({ group: key, key, call: "SessionLog.attended", body: { sessionId } });
  lift(tx, sessionId, { by, via: "choice" });
}

/** The day whose bound held them is over. */
export function liftDue(tx: Tx): void {
  for (const { id } of tx.sql.exec<{ id: string }>("SELECT id FROM session WHERE done_at IS NULL AND json_extract(held, '$.until') <= ?", tx.now)) lift(tx, id, null);
  const next = tx.sql.exec<{ at: number | null }>("SELECT MIN(json_extract(held, '$.until')) AS at FROM session WHERE done_at IS NULL AND held IS NOT NULL")[0]!.at;
  if (next !== null) alarms.set(tx.sql, HELD_DUE, next);
}

/**
 * The step that adds the state (schema.ts). Threads the platform had paused a schedule of for this, before the thread had
 * the state, are given it, and one need in place of each schedule's; `columnsOf` says what is there. It changes only what
 * is not so yet, and runs at every start (`completeFolded`): after a revert to a version without the state, that puts
 * right what it left.
 */
export function addHeld(sql: Sql, columnsOf: (table: string) => Set<string>): void {
  const session = columnsOf("session");
  if (!session.has("held")) sql.exec("ALTER TABLE session ADD COLUMN held TEXT");
  if (!session.has("lifts")) sql.exec("ALTER TABLE session ADD COLUMN lifts INTEGER NOT NULL DEFAULT 0");
  // A store of before threads had parents gets those columns after this step (`completeFolded`): it has no schedules.
  if (!session.has("done_at") || !columnsOf("schedule").has("status_reason")) return;
  const paused = "SELECT id FROM schedule WHERE session_id = s.id AND status = 'paused' AND status_reason = 'unattended'";
  const threads = sql.exec<{ id: string; held: string | null }>(
    `SELECT s.id, s.held FROM session s WHERE s.done_at IS NULL AND (s.held IS NOT NULL OR EXISTS (${paused}))
       AND NOT EXISTS (SELECT 1 FROM need WHERE id = 'nd_' || substr(s.id, 4) AND state = 'open')`,
  );
  if (threads.length === 0) return;
  const version = sql.exec<{ version: number }>("UPDATE meta SET version = version + 1 WHERE k = 1 RETURNING version")[0]!.version;
  for (const { id, held } of threads) {
    const state = parse<Held>(held, { ns: [], runs: [], until: null });
    const old = `SELECT 'nd_' || substr(id, 5) FROM (${paused.replace("s.id", "?")})`;
    // A need its owner put away stays so: the thread is held all the same, and its need says it once more.
    sql.exec(
      `INSERT INTO need (id, session_id, what, options, recommend, holds, state, at_seq, at_call, turn_id, created_at, version, audience)
       SELECT ?, s.id, ?, ?, NULL, NULL, 'open', COALESCE((SELECT MAX(at_seq) FROM need WHERE id IN (${old})), 0), NULL, NULL,
         COALESCE((SELECT MAX(created_at) FROM need WHERE id IN (${old})), s.created_at), ?, s.audience
       FROM session s WHERE s.id = ?
       ON CONFLICT(id) DO UPDATE SET what = excluded.what, options = excluded.options, state = 'open', answer = NULL, answered_by = NULL, answered_at = NULL,
         at_seq = MAX(at_seq, excluded.at_seq), created_at = MAX(created_at, excluded.created_at), version = excluded.version`,
      needOfThread(id),
      state.until === null ? WHAT : WHAT_TODAY,
      JSON.stringify([{ label: RESUME }]),
      id,
      id,
      version,
      id,
    );
    sql.exec(`UPDATE need SET state = 'void', version = ? WHERE state = 'open' AND id IN (${old})`, version, id);
    sql.exec("UPDATE session SET held = ?, blocked = 1, version = ? WHERE id = ?", JSON.stringify(state), version, id);
  }
}
