// Following (design 025, section 8.7): the timed checks as code, so nothing depends on a model
// remembering and a check that finds nothing runs no model. `follow` is the handler of the alarm
// purpose `follow` (area-wake.ts arms it); the product's own asks are raised and withdrawn here;
// `ageAreas` is the part of `rule:age` that is about areas and work.
//
// Invariants:
// - Each check is handled once: by its occurrence's key (8.6), written in the transaction that acts.
// - One run sends at most `FOLLOW_WAKES_MAX` turns, in order of due time; the rest wait `FOLLOW_RERUN_MS`.
// - A product ask has one row per session and cause (its id), and at most one open. One a person
//   closed with `leave` is not raised again for the same occurrence.

import { alarms } from "../../durable/alarms.js";
import type { Sql } from "../../durable/sql.js";
import { FOLLOW, HEAR_DUE, QUIET_DUE, STALL_DUE, hasAreas } from "./area-wake.js";
import { readAsk, sessionsOfWork, standingOf, titleOfWork, type AskRec, type WorkRec } from "./area-records.js";
import { iso } from "./iso.js";
import { DAY_MS, FOLLOW_RERUN_MS, FOLLOW_WAKES_MAX, RETAIN_MS, STALL_MS } from "./limits.js";
import { closeHelper, endWait, occurAsk, occurWork, oweTurn, withdrawAsks } from "./mutations/area-effects.js";
import { HEAR_TEXT } from "./mutations/asks.js";
import { QUIET_GRACE_MS } from "./mutations/work-state.js";
import { parse } from "./parse-json.js";
import { readSession, type SessionRec } from "./records.js";
import { summaryOf, working } from "./summary.js";
import { pruneTold } from "./tell.js";
import { transact, type Tx } from "./tx.js";

export type ProductCause = "failed" | "machine_gone" | "quiet" | "stalled" | "turns_refused";

/** Work untouched this long lapses, and a helper idle this long is closed. */
export const LAPSE_MS = 7 * DAY_MS;
/** An area with nothing active this long is `area.quiet`. */
export const AREA_QUIET_MS = 21 * DAY_MS;

const LABELS: Record<string, string> = { retry: "Retry", leave: "Leave", drop: "Drop", stop: "Stop" };
const WHY = "Nothing more happens until you choose.";
/** The options of each cause, in order; the first is the recommendation and never ends or stops anything. */
const OPTIONS: Record<ProductCause, string[]> = {
  failed: ["retry", "leave", "drop"],
  machine_gone: ["retry", "leave", "drop"],
  quiet: ["retry", "leave", "drop"],
  stalled: ["leave", "stop"],
  turns_refused: ["retry", "stop", "leave"],
};

/** The id of the product ask about a session and a cause: `ask_<suffix of the session's id>_<cause>`. */
export const productAskId = (sessionId: string, cause: ProductCause): string => `ask_${sessionId.startsWith("cs_") ? sessionId.slice(3) : sessionId}_${cause}`;

/**
 * Raise the product's ask about a work's session or an area's session. `key`: the occurrence it is
 * raised for. False when it is open already, when the person left this same occurrence alone, or
 * when the session is neither.
 */
export function raiseProductAsk(tx: Tx, s: SessionRec, cause: ProductCause, key: string | null, line: (title: string) => string, why: string = WHY): boolean {
  const st = standingOf(tx.sql, s);
  if (st.part !== "work" && st.part !== "area") return false;
  const area = st.area;
  if (!area) return false;
  const work = st.part === "work" ? st.work : null;
  if (work && work.ended_at !== null) return false;
  const id = productAskId(s.id, cause);
  const title = work ? titleOfWork(work) : area.name;
  // An area is not dropped.
  const options = OPTIONS[cause].filter((o) => work !== null || o !== "drop").map((o) => ({ id: o, label: LABELS[o]! }));
  const text = line(`"${title}"`).slice(0, 200);
  const was = readAsk(tx.sql, id);
  if (was) {
    if (was.state === "open") return false;
    const left = was.state === "answered" && parse<{ choice?: string }>(was.answer, {}).choice === "leave";
    if (left && was.cause_key === key) return false;
    tx.sql.exec(
      "UPDATE ask SET state = 'open', answer = NULL, answered_by = NULL, void_reason = NULL, closed_at = NULL, opened_at = ?, cause_key = ?, line = ?, why = ?, options = ?, recommend = ? WHERE id = ?",
      tx.now,
      key,
      text,
      why,
      JSON.stringify(options),
      options[0]!.id,
      id,
    );
    tx.stamp("ask", id);
  } else {
    tx.sql.exec(
      `INSERT INTO ask (id, work_id, area_id, session_id, for_member, by, source, kind, cause, cause_key, line, why, options, recommend, state, opened_at, version, audience)
       VALUES (?, ?, ?, ?, ?, 'platform', 'product', 'attention', ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      id,
      work?.id ?? null,
      work ? null : area.id,
      s.id,
      area.owner,
      cause,
      key,
      text,
      why,
      JSON.stringify(options),
      options[0]!.id,
      tx.now,
      tx.version(),
      work ? work.audience : `member:${area.owner}`,
    );
  }
  occurAsk(tx, readAsk(tx.sql, id) as AskRec, "open", "platform");
  return true;
}

/**
 * What a session's log said, for the product's asks (8.6, 8.7): called by `acceptSummary` with the
 * kinds of the occurrences it wrote just now and the keys of the first of each.
 */
export function afterSummary(tx: Tx, s: SessionRec, written: Map<string, string>, refused: { key: string; by: string; what: string }[], any: boolean): void {
  if (!hasAreas(tx.sql)) return;
  const st = standingOf(tx.sql, s);
  // Activity on lapsed work brings it back.
  if (any && st.work && st.work.lapsed_at !== null && st.work.ended_at === null) {
    tx.sql.exec("UPDATE work SET lapsed_at = NULL WHERE id = ?", st.work.id);
    tx.stamp("work", st.work.id);
  }
  if (st.part !== "work" && st.part !== "area") return;
  const summary = summaryOf(readSession(tx.sql, s.id) ?? s);
  // The next turn completed: what stopped it is over.
  if (written.has("turn.completed")) withdrawAsks(tx, "session_id = ? AND source = 'product' AND cause IN ('failed', 'machine_gone', 'stalled', 'turns_refused')", [s.id], "rule:follow");
  if (written.has("turn.failed") && summary.lastTurn?.status === "failed") {
    withdrawAsks(tx, "session_id = ? AND source = 'product' AND cause = 'stalled'", [s.id], "rule:follow");
    const error = (summary.lastTurn.error?.message ?? "").split("\n")[0]!.trim() || "the last turn failed";
    raiseProductAsk(tx, s, "failed", written.get("turn.failed")!, (title) => `${title} stopped: ${error}`);
  }
  // A turn of the platform's the log refused is neither dropped nor retried for ever.
  for (const r of refused) {
    if (r.by !== "platform") continue;
    raiseProductAsk(tx, s, "turns_refused", r.key, (title) => `${title} could not be told: ${r.what}`, "It has taken many turns without hearing from you.");
  }
}

/** The handler of the `follow` alarm: every check of 8.7 that is true now and not yet handled. */
export function follow(sql: Sql, now: number): { turns: number; asks: number; more: boolean } {
  if (!hasAreas(sql)) return { turns: 0, asks: 0, more: false };
  const out = transact(sql, now, (tx) => {
    let turns = 0;
    let asks = 0;
    let more = false;

    // The checks that send a turn, in order of due time: a wait over by time, and hear-next.
    const due: { at: number; w: WorkRec; kind: "wait" | "hear" }[] = [
      ...sql.exec<WorkRec>("SELECT * FROM work WHERE ended_at IS NULL AND wait_at IS NOT NULL AND wait_at <= ?", now).map((w) => ({ at: w.wait_at!, w, kind: "wait" as const })),
      ...sql.exec<WorkRec>(`SELECT w.* FROM work w WHERE ${HEAR_DUE} AND w.hear_next_at <= ?`, now).map((w) => ({ at: w.hear_next_at!, w, kind: "hear" as const })),
    ].sort((a, b) => a.at - b.at || a.w.id.localeCompare(b.w.id));
    for (const d of due) {
      if (turns >= FOLLOW_WAKES_MAX) {
        more = true;
        break;
      }
      if (d.kind === "wait") {
        const line = parse<{ line?: string }>(d.w.wait, {}).line ?? "";
        if (endWait(tx, d.w, `The time you were waiting for has come: ${line}.`)) turns += 1;
      } else if (occurWork(tx, d.w, "work.hear", "rule:follow", `${d.w.id}:hear:${d.w.hear_next_at}`)) {
        if (readSession(sql, d.w.session_id)) {
          oweTurn(tx, d.w.session_id, HEAR_TEXT(iso(d.w.hear_next_at!)));
          turns += 1;
        }
      }
    }

    // Still quiet: no report since the promised time and the grace after it.
    for (const w of sql.exec<WorkRec>(`SELECT w.* FROM work w WHERE ${QUIET_DUE} AND w.hear_next_at + ${QUIET_GRACE_MS} <= ?`, now)) {
      const key = `${w.id}:quiet:${w.hear_next_at}`;
      if (!occurWork(tx, w, "work.quiet", "rule:follow", key)) continue;
      const s = readSession(sql, w.session_id);
      const at = iso(w.hear_next_at!);
      if (s && raiseProductAsk(tx, s, "quiet", key, (title) => `${title} has said nothing since ${at}`, `It said you would hear by ${at}.`)) asks += 1;
    }

    // Stalled: a running turn with no activity for `STALL_MS`, once per turn.
    for (const s of sql.exec<SessionRec>(`SELECT s.* FROM session s WHERE ${STALL_DUE} AND COALESCE(s.last_active_at, s.created_at) + ${STALL_MS} <= ?`, now)) {
      const summary = summaryOf(s);
      const st = standingOf(sql, s);
      if (!working(summary) || st.part === "none" || (st.area === null && st.work === null)) continue;
      const key = `${s.id}:stall:${summary.activeTurnId}`;
      if (!tx.occur({ key, kind: "session.stalled", sessionId: s.id, workId: st.work?.id ?? null, areaId: st.area?.id ?? null, by: "rule:follow", audience: s.audience })) continue;
      // On a helper nothing more: its parent's digest says it.
      if (st.part === "helper") continue;
      if (raiseProductAsk(tx, s, "stalled", key, (title) => `${title} has shown no activity for ${Math.round(STALL_MS / 60_000)} minutes`, "Its turn is still running.")) asks += 1;
    }
    return { turns, asks, more };
  });
  // A backlog is worked off a run at a time, so an outage's end does not wake every session at once.
  if (out.more) {
    sql.exec("UPDATE _alarm SET at = NULL WHERE purpose = ?", FOLLOW);
    alarms.set(sql, FOLLOW, now + FOLLOW_RERUN_MS);
  }
  return out;
}

/** `rule:age` for areas and work (8.7, "Ageing"): in the transaction of the hourly run. */
export function ageAreas(tx: Tx): void {
  const sql = tx.sql;
  if (!hasAreas(sql)) return;
  const now = tx.now;
  const idle = now - LAPSE_MS;
  const activeAt = (s: SessionRec): number => s.last_active_at ?? s.created_at;

  // Work lapses: not kept, finished or ended, nothing open or running, seen by its owner since it last changed, and a week with no activity.
  const candidates = sql.exec<WorkRec>(
    `SELECT w.* FROM work w WHERE w.keep = 0 AND w.finished_at IS NULL AND w.ended_at IS NULL AND w.lapsed_at IS NULL AND w.created_at < ? AND COALESCE(w.state_at, 0) < ?
       AND NOT EXISTS (SELECT 1 FROM ask a WHERE a.work_id = w.id AND a.state = 'open')`,
    idle,
    idle,
  );
  for (const w of candidates) {
    const sessions = sessionsOfWork(sql, w);
    if (sessions.some((s) => s.closed_at === null && (working(summaryOf(s)) || summaryOf(s).asks.some((a) => a.status === "open")))) continue;
    if (sessions.some((s) => activeAt(s) >= idle)) continue;
    const owner = sql.exec<{ owner: string }>("SELECT owner FROM area WHERE id = ?", w.area_id)[0]?.owner;
    const seen = owner ? (sql.exec<{ at: number }>("SELECT at FROM seen WHERE member = ? AND subject = ?", owner, w.id)[0]?.at ?? null) : null;
    // Never seen is changed since seen.
    if (seen === null) continue;
    const ids = sessions.map((s) => s.id);
    const result = sql.exec<{ at: number | null }>(`SELECT MAX(COALESCE(state_at, 0)) AS at FROM result WHERE session_id IN (${ids.map(() => "?").join(", ")})`, ...ids)[0]?.at ?? 0;
    const ask = sql.exec<{ at: number | null }>("SELECT MAX(MAX(opened_at), MAX(COALESCE(closed_at, 0))) AS at FROM ask WHERE work_id = ?", w.id)[0]?.at ?? 0;
    if (Math.max(w.state_at ?? 0, result, ask) > seen) continue;
    sql.exec("UPDATE work SET lapsed_at = ? WHERE id = ?", now, w.id);
    tx.stamp("work", w.id);
  }

  // A helper of areas and work with no activity for a week is closed.
  const helpers = sql.exec<SessionRec>(
    `SELECT s.* FROM session s WHERE s.closed_at IS NULL AND s.parent_session IS NOT NULL AND COALESCE(s.last_active_at, s.created_at) < ?
       AND s.id NOT IN (SELECT session_id FROM work) AND s.id NOT IN (SELECT session_id FROM area WHERE session_id IS NOT NULL)`,
    idle,
  );
  for (const s of helpers) {
    const st = standingOf(sql, s);
    if (st.part !== "helper" || (st.area === null && st.work === null) || working(summaryOf(s))) continue;
    closeHelper(tx, s);
  }

  // An area with open work and nothing active for 21 days: `area.quiet`, once for that quiet.
  const areas = sql.exec<{ id: string; audience: string; newest: number }>(
    `SELECT a.id, a.audience, MAX(MAX(COALESCE(s.last_active_at, s.created_at)), MAX(COALESCE(w.state_at, w.created_at))) AS newest
       FROM area a JOIN work w ON w.area_id = a.id AND w.ended_at IS NULL JOIN session s ON s.id = w.session_id
      WHERE a.archived_at IS NULL GROUP BY a.id HAVING newest < ?`,
    now - AREA_QUIET_MS,
  );
  for (const a of areas) {
    const own = sql.exec<{ at: number | null }>("SELECT COALESCE(s.last_active_at, s.created_at) AS at FROM area a JOIN session s ON s.id = a.session_id WHERE a.id = ?", a.id)[0]?.at ?? 0;
    if (own >= now - AREA_QUIET_MS) continue;
    const newest = Math.max(a.newest, own);
    tx.occur({ key: `${a.id}:quiet:${newest}`, kind: "area.quiet", areaId: a.id, by: "rule:age", audience: a.audience });
  }

  pruneTold(sql, now - RETAIN_MS);
}
