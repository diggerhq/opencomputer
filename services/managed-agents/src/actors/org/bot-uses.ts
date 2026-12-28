// What a bot has been seen to do (design 031 3.4): Org's half. The callers are where use happens and will be enforced:
// the edge for a call through a connection (edge/connection-use.ts), the Computer for a checkout and a GitHub token.
//
// Invariants:
// - one row per (bot, kind, id, operation), for the bot and every session beneath it; a session beneath no bot leaves
//   none. A summary: it says that something was done and when last, not how often, nor by which session;
// - `id` is what stays the same when a name changes: a connection's id, a repository's id at GitHub. `label` is the
//   name it last had, for people;
// - a row is what was done, never what was asked for or could have been: a caller records a success, after it;
// - `last_at` may be up to `USE_FRESH_MS` behind, so that a session calling in a loop is not a write per call;
// - a secret is not here: it is given at start, and nobody sees whether it was used.

import type { BotUse } from "../../api-objects/bot.js";
import { cursor } from "../../durable/cursor.js";
import type { Sql } from "../../durable/sql.js";
import { conversationId, personKey } from "./conversations.js";
import { iso } from "./iso.js";
import { botOf, readSession, type SessionRec } from "./records.js";

export type UsedEntry = Pick<BotUse, "kind" | "id" | "label" | "operation">;

/** How far behind `last_at` may be. */
export const USE_FRESH_MS = 5 * 60_000;

export function recordUses(sql: Sql, now: number, sessionId: string, uses: UsedEntry[]): void {
  const session = readSession(sql, sessionId);
  const bot = session && botOf(sql, session);
  if (!bot) return;
  for (const { kind, id, operation, label } of uses) {
    sql.exec(
      `INSERT INTO bot_use (bot, kind, id, operation, label, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (bot, kind, id, operation) DO UPDATE SET label = excluded.label, last_at = MAX(last_at, excluded.last_at)
         WHERE excluded.last_at - last_at >= ? OR label <> excluded.label`,
      bot.id, kind, id, operation, label, now, now, USE_FRESH_MS,
    );
  }
}

interface UseRow {
  kind: BotUse["kind"];
  id: string;
  operation: BotUse["operation"];
  label: string;
  first_at: number;
  last_at: number;
}

/** One page, the latest first; null for a cursor that is not of this list. */
export function usesOf(sql: Sql, bot: string, q: { limit?: number; cursor?: string }): { uses: BotUse[]; nextCursor: string | null } | null {
  const limit = q.limit ?? 20;
  const list = `uses:${bot}`;
  let after: (string | number)[] = [];
  if (q.cursor !== undefined) {
    const place = cursor.read("p", q.cursor);
    if (!place || place[0] !== list || typeof place[1] !== "number" || place.length !== 5) return null;
    after = place.slice(1) as (string | number)[];
  }
  const rows = sql.exec<UseRow & Record<string, unknown>>(
    `SELECT * FROM bot_use WHERE bot = ? ${after.length ? "AND (last_at, kind, id, operation) < (?, ?, ?, ?)" : ""}
       ORDER BY last_at DESC, kind DESC, id DESC, operation DESC LIMIT ?`,
    bot, ...after, limit + 1,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    uses: page.map((r) => ({ kind: r.kind, id: r.id, label: r.label, operation: r.operation, first: iso(r.first_at), last: iso(r.last_at), suggested: r.operation === "checkout" })),
    nextCursor: rows.length > limit && last ? cursor.encode("p", [list, last.last_at, last.kind, last.id, last.operation]) : null,
  };
}

/** Since when the bot's uses are recorded: when recording began here, or when it became a bot, which made its owner's conversation. */
export function observedSince(sql: Sql, bot: SessionRec): string {
  const began = sql.exec<{ uses_since: number | null }>("SELECT uses_since FROM meta")[0]?.uses_since ?? 0;
  const became = readSession(sql, conversationId(bot.id, personKey(bot.owner)))?.created_at ?? bot.created_at;
  return iso(Math.max(began, became));
}
