// The thread writer's storage: one row (contract.ts `ThreadState`). The owed calls are the shared outbox's.

import { dispatchTable } from "../../durable/dispatch.js";
import type { Sql } from "../../durable/sql.js";
import type { ThreadHolder, ThreadOpen, ThreadState } from "./contract.js";
import { goneTable } from "./lost.js";

export const STEPS: ((sql: Sql) => void)[] = [
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS thread (
      k INTEGER PRIMARY KEY CHECK (k = 1),
      org TEXT NOT NULL, team TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, surface TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, holder TEXT NOT NULL DEFAULT 'runner',
      session TEXT NOT NULL, epoch INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, fold TEXT)`);
  },
  dispatchTable,
  goneTable,
  (sql) => sql.exec("CREATE TABLE retired (k INTEGER PRIMARY KEY CHECK (k = 1))"),
];

interface Row {
  org: string;
  team: string;
  channel: string;
  ts: string;
  generation: number;
  holder: ThreadHolder;
  session: string;
  epoch: number;
  cursor: number;
  fold: string | null;
}

export function read(sql: Sql): ThreadState | null {
  const row = sql.exec<Row>("SELECT org, team, channel, ts, generation, holder, session, epoch, cursor, fold FROM thread WHERE k = 1")[0];
  if (!row) return null;
  const { org, team, channel, ts, generation, holder, session, epoch, cursor } = row;
  return { org, thread: { team, channel, ts }, generation, holder, session, epoch, cursor, fold: row.fold === null ? null : JSON.parse(row.fold) };
}

/**
 * Bind the thread to the session about to write in it. The first call names the thread; later ones must agree.
 * - The same session at the same epoch: nothing changes.
 * - A later epoch of the same session: the epoch is kept; the cursor stays, and the feed walks it back to
 *   where the new epoch starts when the log says so.
 * - An earlier epoch: a late call, ignored.
 * - Another session, thread or organization, or a writer that is `retired`: refused, and nothing is written. A writer
 *   is one session's in one thread for good, so a late call never shows one session's words in another's thread.
 * Runs inside the caller's transaction: `open` commits the binding together with whatever else it owes.
 */
export function bind(sql: Sql, o: ThreadOpen): Refused | undefined {
  if (retired(sql)) return "retired";
  const now = read(sql);
  const { team, channel, ts } = o.surface.thread;
  if (!now) {
    sql.exec("INSERT INTO thread (k, org, team, channel, ts, surface, session, epoch) VALUES (1, ?, ?, ?, ?, ?, ?, ?)", o.org, team, channel, ts, o.surface.id, o.session, o.epoch);
    return undefined;
  }
  if (now.org !== o.org || now.thread.team !== team || now.thread.channel !== channel || now.thread.ts !== ts) {
    return "thread";
  }
  if (now.session !== o.session) return "session";
  if (o.epoch > now.epoch) sql.exec("UPDATE thread SET epoch = ? WHERE k = 1", o.epoch);
  return undefined;
}

/** Why a writer does not take a session. */
export type Refused = "retired" | "thread" | "session";

/** Whether the session is deleted. Nothing is written or sent from then on; asked again after every await. */
export const retired = (sql: Sql): boolean => sql.exec("SELECT 1 FROM retired").length > 0;

/**
 * Forget everything but that this writer is retired, in one transaction: rows, owed calls, alarms. The tables stay, so
 * what was under way when it came finds none of its rows, and writes none (`retired`).
 */
export function erase(sql: Sql): void {
  sql.transaction(() => {
    const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> '_migrations'");
    for (const { name } of tables) sql.exec(`DELETE FROM "${name}"`);
    sql.exec("INSERT INTO retired (k) VALUES (1)");
    sql.arm(null);
  });
}

/**
 * Whether a call may be sent. One made under `generation`: the platform holds the thread, and it has not changed hands
 * since. The platform's own posts, which no generation holds: until the writer is retired.
 */
export function holds(sql: Sql, generation?: number): boolean {
  if (generation === undefined) return !retired(sql);
  return sql.exec("SELECT 1 FROM thread WHERE k = 1 AND holder = 'platform' AND generation = ?", generation).length > 0;
}

/** Move the cursor and the fold together, inside the caller's transaction with the calls they owe. */
export function advance(tx: Sql, cursor: number, fold: unknown): void {
  tx.exec("UPDATE thread SET cursor = ?, fold = ? WHERE k = 1", cursor, fold === null ? null : JSON.stringify(fold));
}
