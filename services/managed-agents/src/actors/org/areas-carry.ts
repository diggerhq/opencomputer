// `areasCarry` (work 171, section 4.3): what step 6 could not do with only `Sql`, done after it in
// ordinary transactions, at most `CARRY_BATCH` sessions a run, re-arming until nothing is left:
//
//   1. the `start` sessions nothing was ever said to are removed, by the path `thread.delete` takes (rule 11);
//   2. a session whose last turn failed and that shows blocked gets the product ask of design 025, section 8.7 (rule 32);
//   3. access is sent for every session the copy tied to work or to an area.
//
// Every action checks state first, so a run that is repeated or cut short does no harm. When it
// finishes it logs the count check of section 4.8 and sets `meta.areas_carried`.

import type { Sql } from "../../durable/sql.js";
import { alarms } from "../../durable/alarms.js";
import type { Emitter } from "../../telemetry/log-emitter.js";
import { SESSION_FACTS, turnless, type SessionFacts } from "./areas-copy.js";
import { deleteThread } from "./mutations/thread.js";
import { readPlace, readSession } from "./records.js";
import { AREAS_CARRY, hasAreas } from "./schema-step6.js";
import { transact } from "./tx.js";

/** Sessions handled in one run. */
export const CARRY_BATCH = 50;

/** The id of the product ask about a session's failed turn (design 025, section 8.7): `ask_<suffix>_failed`. */
export const failedAskId = (sessionId: string): string => `ask_${sessionId.startsWith("cs_") ? sessionId.slice(3) : sessionId}_failed`;

interface Meta {
  areas_at: number | null;
  areas_carried: number;
  areas_carry_after: string | null;
}
const metaOf = (sql: Sql): Meta | null => sql.exec<Meta>("SELECT areas_at, areas_carried, areas_carry_after FROM meta WHERE k = 1")[0] ?? null;

/** One run. True when the carry is finished (now or before). Otherwise it armed itself to run again. */
export function areasCarry(sql: Sql, now: number, emit?: Emitter): boolean {
  if (!hasAreas(sql)) return true;
  const meta = metaOf(sql);
  if (!meta || meta.areas_carried === 1) return true;
  // A store that held nothing when the step ran has nothing to carry.
  const at = meta.areas_at;
  let left = CARRY_BATCH;

  if (at !== null) {
    transact(sql, now, (tx) => {
      // 1. Rule 11. Still turnless now: one a person has since spoken to is left alone.
      const starts = sql
        .exec<SessionFacts>(`SELECT ${SESSION_FACTS} FROM session s WHERE s.role = 'start' AND s.work_id IS NULL AND s.parent_session IS NULL AND s.created_at <= ? ORDER BY s.id`, at)
        .filter(turnless);
      for (const facts of starts) {
        if (left === 0) break;
        const s = readSession(sql, facts.id);
        if (!s) continue;
        deleteThread(tx, "platform", s, readPlace(sql, s.id));
        left -= 1;
      }

      // 2. Rule 32. The ask's id is its key: one that exists, open or closed, is not raised again here.
      for (const f of failures(sql, at)) {
        if (left === 0) break;
        const cause = sql.exec<{ key: string }>("SELECT key FROM occurrence WHERE session_id = ? AND kind = 'turn.failed' ORDER BY n DESC LIMIT 1", f.id)[0]?.key ?? null;
        const error = (f.error ?? "the last turn failed").split("\n")[0]!.trim() || "the last turn failed";
        const options = [
          { id: "retry", label: "Retry" },
          { id: "leave", label: "Leave" },
          // An area is not dropped.
          ...(f.work_id === null ? [] : [{ id: "drop", label: "Drop" }]),
        ];
        sql.exec(
          `INSERT INTO ask (id, work_id, area_id, session_id, for_member, by, source, kind, cause, cause_key, line, why, options, recommend, if_left, state, opened_at, version, audience)
           VALUES (?, ?, ?, ?, ?, 'platform', 'product', 'attention', 'failed', ?, ?, 'Nothing more happens until you choose.', ?, 'retry', '{"wait":true}', 'open', ?, ?, ?)`,
          failedAskId(f.id),
          f.work_id,
          f.work_id === null ? f.area_id : null,
          f.id,
          f.for_member,
          cause,
          `"${f.title ?? "Untitled"}" stopped: ${error}`.slice(0, 200),
          JSON.stringify(options),
          now,
          tx.version(),
          f.work_id === null ? `member:${f.for_member}` : f.audience,
        );
        left -= 1;
      }

      // 3. Access, in id order from where the last run stopped.
      if (left > 0) {
        const ids = sql.exec<{ id: string }>(
          "SELECT id FROM session WHERE id > ? AND (work_id IS NOT NULL OR id IN (SELECT session_id FROM area WHERE session_id IS NOT NULL)) ORDER BY id LIMIT ?",
          meta.areas_carry_after ?? "",
          left,
        );
        for (const { id } of ids) tx.sendAccess(id);
        if (ids.length > 0) sql.exec("UPDATE meta SET areas_carry_after = ? WHERE k = 1", ids[ids.length - 1]!.id);
        left -= ids.length;
      }
    });
    // The batch was used up: there may be more.
    if (left === 0) {
      alarms.set(sql, AREAS_CARRY, now);
      return false;
    }
  }

  const check = carryCheck(sql);
  emit?.("org.areas_carried", { ...check.counts, needing: check.before.length, shown: check.after.length, helpers_ready: check.helpers24.length, helpers_failed: check.helpers33.length, ok: check.ok });
  if (!check.ok) emit?.("org.areas_carry_mismatch", { lost: check.lost.slice(0, 20), extra: check.extra.slice(0, 20), lost_count: check.lost.length, extra_count: check.extra.length }, "error");
  sql.exec("UPDATE meta SET areas_carried = 1 WHERE k = 1");
  return true;
}

interface Failure {
  id: string;
  title: string | null;
  audience: string;
  error: string | null;
  work_id: string | null;
  area_id: string;
  for_member: string;
}

/**
 * The sessions rule 32 names that have no ask yet: from before the step, showing blocked, their last
 * turn failed, and either the session of work that is open and not lapsed (whose thread is open and
 * not under Earlier) or the session of an area that is not archived. A helper is not among them (rule 33).
 */
function failures(sql: Sql, at: number): Failure[] {
  const failed = `s.created_at <= ? AND s.blocked = 1 AND json_valid(s.summary) AND json_extract(s.summary, '$.lastTurn.status') = 'failed'
    AND NOT EXISTS (SELECT 1 FROM ask k WHERE k.id = 'ask_' || CASE WHEN substr(s.id, 1, 3) = 'cs_' THEN substr(s.id, 4) ELSE s.id END || '_failed')`;
  const error = "COALESCE(json_extract(s.summary, '$.lastTurn.error.message'), json_extract(s.summary, '$.lastTurn.error.code')) AS error";
  const ofWork = sql.exec<Failure>(
    `SELECT s.id, COALESCE(w.title, s.title) AS title, s.audience, ${error}, w.id AS work_id, w.area_id, a.owner AS for_member
     FROM session s JOIN work w ON w.session_id = s.id JOIN area a ON a.id = w.area_id JOIN place p ON p.session_id = s.id
     WHERE ${failed} AND w.ended_at IS NULL AND w.lapsed_at IS NULL AND p.done_at IS NULL AND p.earlier_at IS NULL ORDER BY s.id`,
    at,
  );
  const ofArea = sql.exec<Failure>(
    `SELECT s.id, a.name AS title, s.audience, ${error}, NULL AS work_id, a.id AS area_id, a.owner AS for_member
     FROM session s JOIN area a ON a.session_id = s.id WHERE ${failed} AND a.archived_at IS NULL ORDER BY s.id`,
    at,
  );
  return [...ofWork, ...ofArea];
}

/** The count check of work 171, section 4.8, over one store. */
export interface CarryCheck {
  /** What was read, and what was written from it. */
  counts: { tracks: number; threads: number; proposals: number; attention: number; ready: number; areas: number; work: number; asks: number; finished: number };
  /** The sessions that need the person by the old tables: blocked, an unseen ready mark, or the target of an open proposal. */
  before: string[];
  /** The sessions that need the person by the new ones: an open ask raised by or about it, an open session ask, or its work finished. */
  after: string[];
  /** Helpers with an unseen ready mark and nothing else that shows (rule 24): their parent was woken. */
  helpers24: string[];
  /** Helpers whose last turn failed and nothing else that shows (rule 33): their parent was woken. */
  helpers33: string[];
  /** In `before`, not in `after`, and not a helper of rules 24 and 33. */
  lost: string[];
  /** In `after`, not in `before`. */
  extra: string[];
  ok: boolean;
}

/**
 * Nothing that needs the person is lost, and nothing new is claimed (work 171, section 4.8). A
 * statement about sets, over the sessions that are from before the step and on the screen today: a
 * thread that is open and not under Earlier, or a track's agent session.
 */
export function carryCheck(sql: Sql): CarryCheck {
  const n = (query: string): number => sql.exec<{ n: number }>(query)[0]?.n ?? 0;
  const unseen = "p.ready_seq IS NOT NULL AND p.ready_seq > COALESCE((SELECT read_seq FROM read r WHERE r.member = s.owner AND r.session_id = s.id), 0)";
  const counts = {
    tracks: n("SELECT COUNT(*) AS n FROM track"),
    threads: n("SELECT COUNT(*) AS n FROM place"),
    proposals: n("SELECT COUNT(*) AS n FROM proposal WHERE state = 'open'"),
    attention: n("SELECT COUNT(*) AS n FROM place WHERE attention IS NOT NULL"),
    ready: n(`SELECT COUNT(*) AS n FROM place p JOIN session s ON s.id = p.session_id WHERE ${unseen}`),
    areas: hasAreas(sql) ? n("SELECT COUNT(*) AS n FROM area") : 0,
    work: hasAreas(sql) ? n("SELECT COUNT(*) AS n FROM work") : 0,
    asks: hasAreas(sql) ? n("SELECT COUNT(*) AS n FROM ask") : 0,
    finished: hasAreas(sql) ? n("SELECT COUNT(*) AS n FROM work WHERE finished_at IS NOT NULL") : 0,
  };
  const out: CarryCheck = { counts, before: [], after: [], helpers24: [], helpers33: [], lost: [], extra: [], ok: true };
  const at = hasAreas(sql) ? (metaOf(sql)?.areas_at ?? null) : null;
  if (at === null) return out;

  const rows = sql.exec<SessionFacts & { blocked: number; ready: number; proposed: number; asked: number; session_ask: number; finished: number; failed: number }>(
    `SELECT ${SESSION_FACTS}, s.blocked,
       CASE WHEN ${unseen} THEN 1 ELSE 0 END AS ready,
       (EXISTS (SELECT 1 FROM proposal x WHERE x.state = 'open' AND x.target = s.id)
         OR EXISTS (SELECT 1 FROM proposal x JOIN track t ON t.id = x.target WHERE x.state = 'open' AND t.agent_session = s.id)) AS proposed,
       EXISTS (SELECT 1 FROM ask k WHERE k.session_id = s.id AND k.state = 'open') AS asked,
       CASE WHEN json_valid(s.summary) THEN EXISTS (SELECT 1 FROM json_each(s.summary, '$.asks') j WHERE json_extract(j.value, '$.status') = 'open') ELSE 0 END AS session_ask,
       EXISTS (SELECT 1 FROM work w WHERE w.session_id = s.id AND w.finished_at IS NOT NULL AND w.ended_at IS NULL) AS finished,
       CASE WHEN json_valid(s.summary) AND json_extract(s.summary, '$.lastTurn.status') = 'failed' THEN 1 ELSE 0 END AS failed
     FROM session s LEFT JOIN place p ON p.session_id = s.id
     WHERE s.created_at <= ?
       AND ((p.session_id IS NOT NULL AND p.done_at IS NULL AND p.earlier_at IS NULL) OR s.id IN (SELECT session_id FROM area WHERE session_id IS NOT NULL))
     ORDER BY s.id`,
    at,
  );
  for (const s of rows) {
    if (turnless(s)) continue;
    const before = s.blocked === 1 || s.ready === 1 || s.proposed === 1;
    const after = s.asked === 1 || s.session_ask === 1 || s.finished === 1;
    if (before) out.before.push(s.id);
    if (after) out.after.push(s.id);
    if (after && !before) out.extra.push(s.id);
    if (!before || after) continue;
    const helper = s.parent !== null;
    if (helper && s.ready === 1) out.helpers24.push(s.id);
    if (helper && s.failed === 1) out.helpers33.push(s.id);
    if (!(helper && (s.ready === 1 || s.failed === 1))) out.lost.push(s.id);
  }
  out.ok = out.lost.length === 0 && out.extra.length === 0;
  return out;
}
