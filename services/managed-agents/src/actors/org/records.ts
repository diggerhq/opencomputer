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
  /** `actor`: a person's actor (org/actor.ts), which is no thread. `start`: one the migration left to be removed (work 174 5.1 rule 9). */
  role: "track" | "start" | "actor" | null;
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
  /** 1 for a bot (design 028): a top-level thread that does not end. */
  bot: number;
  /** Who last set `bot`, either way; null while nobody did. */
  bot_by: string | null;
  /** When it was last checked in on, and how many times since anything else ran in it (check-in.ts). */
  checked_at: number | null;
  checks: number;
  brought_back_at: number | null;
  earlier_at: number | null;
  /** Since when this top-level thread has had a thread or a result under it; set once. */
  thing_since: number | null;
  /** The id of the track this thread was before design 026: what an older client's `trackId` resolves through. */
  was_track: string | null;
  /** Where the work stands, as the track this thread was said it, and when. Read only by a client from before threads had parents (legacy-projection.ts). */
  stand: string | null;
  stand_at: number | null;
  /** What stands above its text box (mutations/page.ts): the agent's summary, when it last said it holds, its suggested replies (JSON), and since when a person has put them away. */
  page_summary: string | null;
  page_summary_at: number | null;
  page_replies: string | null;
  page_replies_at: number | null;
  page_hidden_at: number | null;
  /** The run of a schedule this thread is (design 027); null for any other. */
  run_of: string | null;
  /** What waited in a thread the removed limit on unattended turns held, JSON, until it is let go (unattended.ts); `lifts` is unused. */
  held: string | null;
  lifts: number;
}

export type Raw = Record<string, unknown> & { version: number; audience: string };

export const readSession = (sql: Sql, id: string): SessionRec | null => sql.exec<SessionRec>("SELECT * FROM session WHERE id = ?", id)[0] ?? null;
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
