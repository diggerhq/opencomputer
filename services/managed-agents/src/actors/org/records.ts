// Org's tables' rows, as stored, and their reads by key.

import type { Sql } from "../../durable/sql.js";

export interface SessionRec {
  id: string;
  owner: string;
  owner_name: string | null;
  owner_email: string | null;
  origin: string;
  slack_thread_key: string | null;
  machine: string;
  /** Only a start session the migration left to be removed (work 174 5.1 rule 9) still has one. */
  role: "track" | "start" | null;
  created_at: number;
  created_by: string;
  title: string | null;
  title_by: string | null;
  former_titles: string;
  writers: string;
  aside: string | null;
  metadata: string | null;
  blocked: number;
  revision: number;
  summary: string;
  create_hash: string | null;
  last_active_at: number | null;
  version: number;
  audience: string;
  /** The thread it is under; null for a top-level thread (design 026 5.4). */
  parent_session: string | null;
  position: number;
  placed_by: string | null;
  done_at: number | null;
  done_by: string | null;
  outcome: string | null;
  keep: number;
  brought_back_at: number | null;
  earlier_at: number | null;
  /** Since when this top-level thread has had a thread or a result under it; set once. */
  thing_since: number | null;
  /** The id of the track this thread was before design 026: what an older client's `trackId` resolves through. */
  was_track: string | null;
}

export interface PlaceRec {
  session_id: string;
  track_id: string | null;
  position: number;
  placed_by: string;
  parent_session: string | null;
  done_at: number | null;
  outcome: string | null;
  done_by: string | null;
  keep: number;
  brought_back_at: number | null;
  earlier_at: number | null;
  ready_seq: number | null;
  ready_what: string | null;
  ready_result: string | null;
  attention: string | null;
  version: number;
  audience: string;
}

export interface TrackRec {
  id: string;
  owner: string;
  name: string | null;
  name_by: string | null;
  former_names: string;
  stand: string | null;
  stand_at: number | null;
  agent_session: string;
  position: number;
  keep: number;
  done_at: number | null;
  outcome: string | null;
  created_by: string;
  version: number;
  audience: string;
}

export type Raw = Record<string, unknown> & { version: number; audience: string };

export const readSession = (sql: Sql, id: string): SessionRec | null => sql.exec<SessionRec>("SELECT * FROM session WHERE id = ?", id)[0] ?? null;
export const readPlace = (sql: Sql, sessionId: string): PlaceRec | null => sql.exec<PlaceRec>("SELECT * FROM place WHERE session_id = ?", sessionId)[0] ?? null;
export const readTrack = (sql: Sql, id: string): TrackRec | null => sql.exec<TrackRec>("SELECT * FROM track WHERE id = ?", id)[0] ?? null;
/** The thread a track became (work 174 5.1 rule 1): what an older client's `trackId` names. */
export const threadOfTrack = (sql: Sql, trackId: string): SessionRec | null => sql.exec<SessionRec>("SELECT * FROM session WHERE was_track = ?", trackId)[0] ?? null;
/** The threads directly under one. */
export const childrenOf = (sql: Sql, id: string): SessionRec[] => sql.exec<SessionRec>("SELECT * FROM session WHERE parent_session = ? ORDER BY position, id", id);
/** A thread and those above it, itself first, the top-level one last. */
export function chainOf(sql: Sql, s: SessionRec): SessionRec[] {
  const out = [s];
  const seen = new Set([s.id]);
  for (let up = s.parent_session; up !== null && !seen.has(up); ) {
    const next = readSession(sql, up);
    if (!next) break;
    out.push(next);
    seen.add(next.id);
    up = next.parent_session;
  }
  return out;
}
/** The top-level thread above a thread, or itself. */
export const topOf = (sql: Sql, s: SessionRec): SessionRec => chainOf(sql, s).at(-1)!;
/** Every thread under one, nearest first. */
export function descendantsOf(sql: Sql, id: string): SessionRec[] {
  const out: SessionRec[] = [];
  const seen = new Set([id]);
  for (let level = [id]; level.length > 0; ) {
    const next: string[] = [];
    for (const up of level) {
      for (const child of childrenOf(sql, up)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        out.push(child);
        next.push(child.id);
      }
    }
    level = next;
  }
  return out;
}
