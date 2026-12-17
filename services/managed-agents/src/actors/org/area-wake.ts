// Who an occurrence of areas and work wakes, and when the follow alarm is next due (design 025,
// sections 8.6 "Who is woken" and 8.7 "Arming"). Read by the transaction's end (tx.ts); pure over
// the rows. The digest a wake carries is area-digest.ts; what the alarm does is follow.ts.
//
// Invariants:
// - A session is never woken by its own occurrence, and never by what its own agent did.
// - The alarm's time is always computed from the rows; a time already handled is left out by its
//   occurrence's key.

import { alarms } from "../../durable/alarms.js";
import type { Sql } from "../../durable/sql.js";
import { readArea, readAsk, readWork, standingOf, type AreaRec } from "./area-records.js";
import { FOLLOW_RERUN_MS, STALL_MS } from "./limits.js";
import { QUIET_GRACE_MS } from "./mutations/work-state.js";
import { readSession } from "./records.js";

/** The alarm purpose of 8.7. */
export const FOLLOW = "follow";

/** A helper's occurrences its parent is told of. */
export const HELPER_KINDS = new Set(["turn.completed", "turn.failed", "turn.cancelled", "ask.opened", "session.stalled", "session.told", "message.received"]);
/** What an area's session is told of. */
export const AREA_KINDS = new Set(["work.started", "work.finished", "work.ended", "work.moved", "area.quiet", "ask.raised"]);
/** Every kind `areaWakes` may answer for. */
export const AREA_WAKE_KINDS = new Set([...HELPER_KINDS, ...AREA_KINDS, "result.changed", "ask.withdrawn"]);

export const hasAreas = (sql: Sql): boolean => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work'").length > 0;

interface Occ {
  kind: string;
  session_id: string | null;
  work_id: string | null;
  area_id: string | null;
  ask_id: string | null;
  by: string | null;
}

const byAgent = (by: string | null): boolean => by !== null && by.startsWith("agent:");

/**
 * The sessions occurrence `n` wakes with a digest (8.6, the table), and the areas it would wake that
 * have no session yet (the caller makes one: "made if the area has none").
 */
export function areaWakes(sql: Sql, n: number): { sessions: string[]; areas: AreaRec[] } {
  const none = { sessions: [], areas: [] };
  if (!hasAreas(sql)) return none;
  const o = sql.exec<Occ>("SELECT kind, session_id, work_id, area_id, ask_id, by FROM occurrence WHERE n = ?", n)[0];
  if (!o || !AREA_WAKE_KINDS.has(o.kind)) return none;
  const sessions: string[] = [];
  const areas: AreaRec[] = [];
  const toArea = (id: string | null): void => {
    const a = id ? readArea(sql, id) : null;
    if (!a || a.archived_at !== null) return;
    if (a.session_id === null) areas.push(a);
    else sessions.push(a.session_id);
  };

  if (HELPER_KINDS.has(o.kind)) {
    const s = o.session_id ? readSession(sql, o.session_id) : null;
    if (!s || s.parent_session === null) return none;
    // Of a helper's turns, only a person's line to it.
    if (o.kind === "message.received" && !(o.by ?? "").startsWith("user:")) return none;
    const st = standingOf(sql, s);
    if (st.part !== "helper" || (st.area === null && st.work === null)) return none;
    const parent = readSession(sql, s.parent_session);
    if (parent && parent.closed_at === null) sessions.push(parent.id);
  } else if (o.kind === "result.changed") {
    // By a person or the platform, on a result of the work: the work's session.
    if (byAgent(o.by) || !o.session_id) return none;
    const s = readSession(sql, o.session_id);
    const work = s ? standingOf(sql, s).work : null;
    if (work && work.ended_at === null) sessions.push(work.session_id);
  } else if (o.kind === "ask.withdrawn") {
    // By a person or the platform: the session that raised it.
    const ask = o.ask_id ? readAsk(sql, o.ask_id) : null;
    if (!ask || ask.source !== "agent" || byAgent(o.by)) return none;
    const work = ask.work_id ? readWork(sql, ask.work_id) : null;
    if (work && work.ended_at !== null) return none;
    const s = readSession(sql, ask.session_id);
    if (s && s.closed_at === null) sessions.push(s.id);
  } else if (o.kind === "ask.raised") {
    // A product ask on work: the work's area.
    const ask = o.ask_id ? readAsk(sql, o.ask_id) : null;
    if (!ask || ask.source !== "product" || ask.work_id === null) return none;
    toArea(readWork(sql, ask.work_id)?.area_id ?? null);
  } else toArea(o.area_id);

  const mine = (target: string): boolean => target === o.session_id || o.by === `agent:${target}`;
  return {
    sessions: [...new Set(sessions)].filter((t) => !mine(t)),
    // A new session did nothing itself; but work its own agent started could not be: it has none yet.
    areas,
  };
}

/** The sessions the stall check reads: of areas and work, open, with a turn running. */
export const RUNNING = `s.closed_at IS NULL AND json_valid(s.summary) AND json_extract(s.summary, '$.activeTurnId') IS NOT NULL
  AND (s.work_id IS NOT NULL OR s.parent_session IS NOT NULL OR s.id IN (SELECT session_id FROM area WHERE session_id IS NOT NULL) OR s.id IN (SELECT session_id FROM work))`;
export const STALL_KEY = "s.id || ':stall:' || json_extract(s.summary, '$.activeTurnId')";
const unhandled = (key: string): string => `NOT EXISTS (SELECT 1 FROM occurrence o WHERE o.key = ${key})`;
export const HEAR_DUE = `w.ended_at IS NULL AND w.finished_at IS NULL AND w.hear_next_at IS NOT NULL AND ${unhandled("w.id || ':hear:' || w.hear_next_at")}`;
export const QUIET_DUE = `w.ended_at IS NULL AND w.finished_at IS NULL AND w.hear_next_at IS NOT NULL AND ${unhandled("w.id || ':quiet:' || w.hear_next_at")}`;
export const STALL_DUE = `${RUNNING} AND ${unhandled(STALL_KEY)}`;

/** The earliest time a check of `follow` becomes true and has not been handled; null when there is none. */
export function nextFollow(sql: Sql): number | null {
  if (!hasAreas(sql)) return null;
  const times = [
    sql.exec<{ at: number | null }>("SELECT MIN(wait_at) AS at FROM work WHERE ended_at IS NULL AND wait_at IS NOT NULL")[0]?.at ?? null,
    sql.exec<{ at: number | null }>(`SELECT MIN(w.hear_next_at) AS at FROM work w WHERE ${HEAR_DUE}`)[0]?.at ?? null,
    sql.exec<{ at: number | null }>(`SELECT MIN(w.hear_next_at) + ${QUIET_GRACE_MS} AS at FROM work w WHERE ${QUIET_DUE}`)[0]?.at ?? null,
    sql.exec<{ at: number | null }>(`SELECT MIN(COALESCE(s.last_active_at, s.created_at)) + ${STALL_MS} AS at FROM session s WHERE ${STALL_DUE}`)[0]?.at ?? null,
  ].filter((t): t is number => t !== null);
  return times.length > 0 ? Math.min(...times) : null;
}

/**
 * Set the `follow` alarm to `nextFollow`, or clear it. Recomputed, never adjusted. What is overdue
 * runs now, unless a run already put the rest off (`FOLLOW_RERUN_MS`): then that time stands.
 */
export function armFollow(sql: Sql, now: number): void {
  if (!hasAreas(sql)) return;
  const next = nextFollow(sql);
  const row = sql.exec<{ at: number | null }>("SELECT at FROM _alarm WHERE purpose = ?", FOLLOW)[0];
  const set = row?.at ?? null;
  if (next === null) {
    if (set !== null) alarms.clear(sql, FOLLOW);
    return;
  }
  let at = Math.floor(next);
  if (at <= now) at = set !== null && set > now && set <= now + FOLLOW_RERUN_MS ? set : now;
  if (set === at) return;
  if (row) sql.exec("UPDATE _alarm SET at = NULL WHERE purpose = ?", FOLLOW);
  alarms.set(sql, FOLLOW, at);
}
