// Where a thread may go (design 026 5.5): `placeRefusal` of work/derive.ts, over the rows.

import type { Sql } from "../../durable/sql.js";
import { isPublished } from "./bot-state.js";
import { chainOf, descendantsOf, readSession, type SessionRec } from "./records.js";
import { THREAD_DEPTH_MAX } from "./mutations/table.js";

/** How many levels a thread and what is under it take: 1 for a thread with nothing under it. */
export function heightOf(sql: Sql, id: string): number {
  let height = 1;
  const depth = new Map<string, number>([[id, 1]]);
  for (const d of descendantsOf(sql, id)) {
    const at = (depth.get(d.parent_session ?? id) ?? 1) + 1;
    depth.set(d.id, at);
    if (at > height) height = at;
  }
  return height;
}

export type PlaceRefusal = "cycle" | "too_deep" | "not_top" | "is_conversation" | "bot_boundary";

/**
 * Why a thread may not go under `parent`: `cycle` under itself or a thread under it, `too_deep` when it or anything
 * under it would be deeper than the cap, `not_top` for a bot, which is a top-level thread (design 028 7),
 * `is_conversation` for a bot's conversation, which stays where it is and has nothing beneath it (design 028 3.4),
 * `bot_boundary` for a move into or out of what is beneath a published bot (design 031 2). A top-level thread is depth 1.
 */
export function placeRefusal(sql: Sql, id: string, parent: string | null): PlaceRefusal | null {
  const s = readSession(sql, id);
  // By its key, not by what it is beneath: one that stayed under a thread that is no bot now is its conversation again when it is one.
  if (s && s.conversation_key !== null) return "is_conversation";
  // Whom a thread acts as is written once, so it stays among those that act as the same. A published bot is at the top itself.
  if (parent === null) return s && s.subject !== null && !isPublished(s) ? "bot_boundary" : null;
  const p = readSession(sql, parent);
  if (!p) return null;
  if (p.conversation_key !== null) return "is_conversation";
  if (s?.bot === 1) return "not_top";
  if (s && s.subject !== p.subject) return "bot_boundary";
  const chain = chainOf(sql, p);
  if (chain.some((a) => a.id === id)) return "cycle";
  return chain.length + heightOf(sql, id) > THREAD_DEPTH_MAX ? "too_deep" : null;
}

/** Why `p` has nothing more beneath it, whoever starts it: it is a bot's conversation, or as deep as a thread goes. */
export function fullRefusal(sql: Sql, p: SessionRec): "is_conversation" | "too_deep" | null {
  if (p.conversation_key !== null) return "is_conversation";
  return chainOf(sql, p).length + 1 > THREAD_DEPTH_MAX ? "too_deep" : null;
}

/**
 * Why no thread is started under `parent` (null: at the top level) by one who acts as `as`: a thread's `subject`, or null
 * for a person and all that acts as one. Beneath a published bot, only what acts as it starts a thread, and nowhere else
 * (design 031 2). A schedule's run is started by its own thread, so only `fullRefusal` can refuse it.
 */
export function startRefusal(sql: Sql, as: string | null, parent: string | null): PlaceRefusal | null {
  const p = parent === null ? null : readSession(sql, parent);
  const full = p && fullRefusal(sql, p);
  if (full === "is_conversation") return full;
  return (p?.subject ?? null) !== as ? "bot_boundary" : full;
}
