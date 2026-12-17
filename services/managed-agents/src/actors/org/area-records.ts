// The rows of areas, work and asks as stored (design 025, section 8.2), their reads by key, and what
// a session is among them: an area's session, a work's session, or a helper.

import { crockfordId } from "../../ids/crockford.js";
import type { Sql } from "../../durable/sql.js";
import { readSession, type SessionRec } from "./records.js";
import type { Tx } from "./tx.js";

export interface AreaRec {
  id: string;
  owner: string;
  name: string;
  name_by: string | null;
  held_to: string | null;
  held_by: string | null;
  instructions: string;
  session_id: string | null;
  is_default: number;
  archived_at: number | null;
  created_at: number;
  version: number;
  audience: string;
}

export interface WorkRec {
  id: string;
  area_id: string;
  placed_by: string | null;
  session_id: string;
  title: string | null;
  title_by: string | null;
  aim: string | null;
  stands: string | null;
  next: string | null;
  hear_next_at: number | null;
  wait_at: number | null;
  wait: string | null;
  state_at: number | null;
  finished_at: number | null;
  finish_line: string | null;
  finish_result: string | null;
  ended_at: number | null;
  ended_as: "done" | "dropped" | null;
  keep: number;
  lapsed_at: number | null;
  position: number;
  created_at: number;
  created_by: string;
  version: number;
  audience: string;
}

export interface AskRec {
  id: string;
  work_id: string | null;
  area_id: string | null;
  session_id: string;
  for_member: string;
  by: string;
  source: "agent" | "product";
  kind: "choose" | "provide" | "attention";
  cause: string | null;
  cause_key: string | null;
  line: string;
  why: string;
  options: string;
  accepts: "text" | "file" | null;
  recommend: string | null;
  state: "open" | "answered" | "withdrawn" | "void";
  answer: string | null;
  answered_by: string | null;
  void_reason: string | null;
  opened_at: number;
  closed_at: number | null;
  version: number;
  audience: string;
}

export const isAreaId = (v: unknown): v is string => typeof v === "string" && /^ar_[0-9A-Za-z]{4,40}$/.test(v);
export const isWorkId = (v: unknown): v is string => typeof v === "string" && /^wk_[0-9A-Za-z]{4,40}$/.test(v);
export const isAskId = (v: unknown): v is string => typeof v === "string" && /^ask_[0-9A-Za-z_]{4,60}$/.test(v);

export const readArea = (sql: Sql, id: string): AreaRec | null => sql.exec<AreaRec>("SELECT * FROM area WHERE id = ?", id)[0] ?? null;
export const readWork = (sql: Sql, id: string): WorkRec | null => sql.exec<WorkRec>("SELECT * FROM work WHERE id = ?", id)[0] ?? null;
export const readAsk = (sql: Sql, id: string): AskRec | null => sql.exec<AskRec>("SELECT * FROM ask WHERE id = ?", id)[0] ?? null;
/** The area whose session this is. */
export const areaOfSession = (sql: Sql, sessionId: string): AreaRec | null => sql.exec<AreaRec>("SELECT * FROM area WHERE session_id = ?", sessionId)[0] ?? null;
/** The work whose own session this is. */
export const workOfSession = (sql: Sql, sessionId: string): WorkRec | null => sql.exec<WorkRec>("SELECT * FROM work WHERE session_id = ?", sessionId)[0] ?? null;

/**
 * Where a session stands (025, section 8.3): its part, and the area and work it belongs to. A helper
 * under work has `work`; a helper under an area's session has `area` only. `none`: a session nothing
 * of areas and work points at (one made before them that the copy gave no work).
 */
export type Standing =
  | { part: "area"; area: AreaRec; work: null }
  | { part: "work"; area: AreaRec | null; work: WorkRec }
  | { part: "helper"; area: AreaRec | null; work: WorkRec | null; parent: string | null }
  | { part: "none"; area: null; work: null };

export function standingOf(sql: Sql, s: Pick<SessionRec, "id" | "work_id" | "parent_session">): Standing {
  const area = areaOfSession(sql, s.id);
  if (area) return { part: "area", area, work: null };
  const own = workOfSession(sql, s.id);
  if (own) return { part: "work", area: readArea(sql, own.area_id), work: own };
  if (s.work_id !== null) {
    const work = readWork(sql, s.work_id);
    if (work) return { part: "helper", area: readArea(sql, work.area_id), work, parent: s.parent_session };
  }
  if (s.parent_session !== null) {
    // A helper under an area's session, at any depth: the first session above it that an area points at.
    let above: string | null = s.parent_session;
    for (let i = 0; above !== null && i < 20; i++) {
      const a = areaOfSession(sql, above);
      if (a) return { part: "helper", area: a, work: null, parent: s.parent_session };
      above = readSession(sql, above)?.parent_session ?? null;
    }
    return { part: "helper", area: null, work: null, parent: s.parent_session };
  }
  return { part: "none", area: null, work: null };
}

/** The sessions of a piece of work: its own, then its helpers. */
export const sessionsOfWork = (sql: Sql, work: Pick<WorkRec, "id" | "session_id">): SessionRec[] =>
  sql.exec<SessionRec>("SELECT * FROM session WHERE id = ? OR work_id = ? ORDER BY (id = ?) DESC, created_at", work.session_id, work.id, work.session_id);

/** The helpers under an area's session, at any depth. */
export function helpersOfArea(sql: Sql, areaSession: string): SessionRec[] {
  return sql.exec<SessionRec>(
    `WITH RECURSIVE under(id, depth) AS (
       SELECT id, 1 FROM session WHERE parent_session = ? AND work_id IS NULL
       UNION ALL SELECT s.id, under.depth + 1 FROM session s JOIN under ON s.parent_session = under.id WHERE s.work_id IS NULL AND under.depth < 20)
     SELECT s.* FROM session s JOIN under ON under.id = s.id`,
    areaSession,
  );
}

/** A person's default area ("General"): made the first time something is placed in it. */
export function defaultArea(tx: Tx, owner: string): AreaRec {
  const have = tx.sql.exec<AreaRec>("SELECT * FROM area WHERE owner = ? AND is_default = 1", owner)[0];
  if (have) return have;
  const id = crockfordId("ar");
  tx.sql.exec("INSERT INTO area (id, owner, name, is_default, created_at, version, audience) VALUES (?, ?, 'General', 1, ?, ?, ?)", id, owner, tx.now, tx.version(), `member:${owner}`);
  return readArea(tx.sql, id)!;
}

/** The audience of an area's rows: its owner's. */
export const areaAudience = (owner: string): string => `member:${owner}`;

/** A work's title as a line names it. */
export const titleOfWork = (w: Pick<WorkRec, "title" | "id">): string => w.title ?? "Untitled";
