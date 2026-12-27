// Where a thread may go (design 026 5.5): `placeRefusal` of work/derive.ts, over the rows.

import type { Sql } from "../../durable/sql.js";
import { chainOf, descendantsOf, readSession } from "./records.js";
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

/**
 * Why a thread (`id`, or one not yet made: null) may not go under `parent`: `cycle` under itself or
 * a thread under it, `too_deep` when it or anything under it would be deeper than the cap, `not_top`
 * for a bot, which is a top-level thread (design 028 7). A top-level thread is depth 1.
 */
export function placeRefusal(sql: Sql, id: string | null, parent: string | null): "cycle" | "too_deep" | "not_top" | null {
  if (parent === null) return null;
  const p = readSession(sql, parent);
  if (!p) return null;
  if (id !== null && readSession(sql, id)?.bot === 1) return "not_top";
  const chain = chainOf(sql, p);
  if (id !== null && chain.some((a) => a.id === id)) return "cycle";
  return chain.length + (id === null ? 1 : heightOf(sql, id)) > THREAD_DEPTH_MAX ? "too_deep" : null;
}
