// The one read of a bot's feed (design 028 7.4): for the API's route.

import type { BotEvent } from "../../api-objects/bot.js";
import { cursor } from "../../durable/cursor.js";
import type { Reply } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import type { BotEventsQuery } from "./contract.js";
import { iso } from "./iso.js";
import { parse } from "./parse-json.js";
import type { SessionRec } from "./records.js";
import { refusal } from "./sessions.js";

interface EventRec {
  [column: string]: unknown;
  n: number;
  key: string;
  type: string;
  session_id: string;
  seq: number | null;
  turn_id: string | null;
  by: string | null;
  data: string;
  at: number;
  conversation_key: string | null;
}

/** A place in one bot's feed: it names its bot, so another's is refused. */
const placeOf = (bot: string, n: number): string => cursor.encode("p", ["feed", bot, n]);

/** The end of a bot's feed now. */
export const feedEnd = (sql: Sql, bot: Pick<SessionRec, "id">): string => placeOf(bot.id, sql.exec<{ n: number | null }>("SELECT MAX(n) AS n FROM bot_event WHERE bot = ?", bot.id)[0]?.n ?? 0);

export function feedOf(sql: Sql, bot: SessionRec, q: BotEventsQuery): Reply<{ events: BotEvent[]; cursor: string; hasMore: boolean }> {
  const back = q.before !== undefined;
  const asked = q.before ?? q.after;
  let from = 0;
  if (asked !== undefined) {
    const place = cursor.read("p", asked);
    const last = sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'bot_event'")[0]?.seq ?? 0;
    if (!place || place[0] !== "feed" || place[1] !== bot.id || typeof place[2] !== "number" || place[2] > last) {
      return refusal("reset", 409, "The cursor is not a place in this feed.", { cursor: feedEnd(sql, bot) });
    }
    from = place[2];
  }
  const limit = q.limit ?? 100;
  const where = ["e.bot = ?", back ? "e.n < ?" : "e.n > ?"];
  const args: unknown[] = [bot.id, from];
  if (q.conversation !== undefined) {
    where.push("s.conversation_key = ? AND s.parent_session = e.bot");
    args.push(q.conversation);
  }
  if (q.types?.length) {
    where.push(`(${q.types.map((t) => (t.endsWith("*") ? "substr(e.type, 1, ?) = ?" : "e.type = ?")).join(" OR ")})`);
    for (const t of q.types) args.push(...(t.endsWith("*") ? [t.length - 1, t.slice(0, -1)] : [t]));
  }
  const rows = sql.exec<EventRec>(
    `SELECT e.*, CASE WHEN s.parent_session = e.bot THEN s.conversation_key END AS conversation_key
       FROM bot_event e JOIN session s ON s.id = e.session_id WHERE ${where.join(" AND ")} ORDER BY e.n ${back ? "DESC" : "ASC"} LIMIT ?`,
    ...args,
    limit + 1,
  );
  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const events = page.map((r) => ({
    id: `ev_${r.key}`,
    type: r.type,
    createdAt: iso(r.at),
    conversation: r.conversation_key,
    sessionId: r.session_id,
    turnId: r.turn_id,
    seq: r.seq,
    actor: r.by,
    data: parse<Record<string, unknown>>(r.data, {}),
  }));
  return { ok: true, events, cursor: page.length > 0 ? placeOf(bot.id, page.at(-1)!.n) : (asked ?? placeOf(bot.id, 0)), hasMore };
}
