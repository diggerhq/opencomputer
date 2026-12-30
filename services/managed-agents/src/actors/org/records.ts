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
  /** The key a conversation is addressed by beneath its bot (design 028 3.2); null for any other thread. Set at insert, never changed. */
  conversation_key: string | null;
  /** On a bot's row: the `n` of `bot_event` its own thread holds up to, and the `n` the one outstanding hand-up ends at. */
  told: number | null;
  telling: number | null;
  /** On a bot's row: the end of its own log when it became a bot (`becomeBot`); null for one that was a bot from its start. Written once. */
  bot_from_seq: number | null;
  /** Whom it acts as: null for its owner, `bot:<id>` for a published bot and everything beneath it (bot-state.ts). Written once. */
  subject: string | null;
  /** On a published bot's row, who may talk to it, as JSON (`BotAudience`); null on every other. Set when it is made. */
  bot_audience: string | null;
  /** On a published bot's row: the private bot it was published from. */
  published_from: string | null;
  /** On a published bot's row: what it was asked to be, as JSON (publish.ts `PublishedWith`). */
  published_with: string | null;
  /** On a published bot's row: when it first took a message; null while it is being published. */
  opened_at: number | null;
  /** Of a published bot: how often what it can use, or who may talk to it, has changed (bot-grants.ts). */
  grants_rev: number;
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
/** The bot a thread is or is beneath (design 028 3.3): the top-level thread above it, when that is a bot. */
export function botOf(sql: Sql, s: SessionRec): SessionRec | null {
  const top = topOf(sql, s);
  return top.bot === 1 && top.parent_session === null ? top : null;
}
/** A conversation: it has a key and its parent is a bot. Beneath a thread that is no longer a bot it is an ordinary thread that keeps its key. */
export function isConversation(sql: Sql, s: SessionRec): boolean {
  if (s.conversation_key === null || s.parent_session === null) return false;
  const parent = readSession(sql, s.parent_session);
  return parent !== null && parent.bot === 1 && parent.parent_session === null;
}
/** A member's name, as the threads they own have it; null when Org has none. */
export const nameOfMember = (sql: Sql, id: string): string | null =>
  sql.exec<{ owner_name: string | null }>("SELECT owner_name FROM session WHERE owner = ? AND owner_name IS NOT NULL LIMIT 1", id)[0]?.owner_name ?? null;
/** `isConversation` in SQL, of the session row aliased `a`. */
export const IS_CONVERSATION = (a: string): string =>
  `(${a}.conversation_key IS NOT NULL AND EXISTS (SELECT 1 FROM session b_ WHERE b_.id = ${a}.parent_session AND b_.bot = 1 AND b_.parent_session IS NULL))`;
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
