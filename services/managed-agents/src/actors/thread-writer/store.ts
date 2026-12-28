// The thread writer's storage: one row (contract.ts `ThreadState`). The owed calls are the shared outbox's.

import { dispatchTable } from "../../durable/dispatch.js";
import type { Sql } from "../../durable/sql.js";
import type { ThreadAbout, ThreadHolder, ThreadOpen, ThreadState } from "./contract.js";

export const STEPS: ((sql: Sql) => void)[] = [
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS thread (
      k INTEGER PRIMARY KEY CHECK (k = 1),
      org TEXT NOT NULL, machine TEXT NOT NULL, opened_at INTEGER NOT NULL DEFAULT 0, opened_seq INTEGER NOT NULL DEFAULT 0, team TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, surface TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, holder TEXT NOT NULL DEFAULT 'runner',
      session TEXT NOT NULL, epoch INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, fold TEXT, about TEXT NOT NULL)`);
  },
  dispatchTable,
];

interface Row {
  org: string;
  machine: string;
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
  const row = sql.exec<Row>("SELECT org, machine, team, channel, ts, generation, holder, session, epoch, cursor, fold FROM thread WHERE k = 1")[0];
  if (!row) return null;
  const { org, machine, team, channel, ts, generation, holder, session, epoch, cursor } = row;
  return { org, machine, thread: { team, channel, ts }, generation, holder, session, epoch, cursor, fold: row.fold === null ? null : JSON.parse(row.fold) };
}

/**
 * Bind the thread to the session about to write in it. The first call names the thread; later ones must agree.
 * - The same session at the same epoch: nothing changes.
 * - A later epoch of the same session: the epoch is kept; the cursor stays, and the feed walks it back to
 *   where the new epoch starts when the log says so.
 * - An earlier epoch: a late call, ignored.
 * - Another session: the thread shows that one from its start. The generation does not change: who may write did not.
 * Runs inside the caller's transaction: `open` commits the binding together with whatever else it owes.
 */
export function bind(sql: Sql, o: ThreadOpen): void {
  const now = read(sql);
  const { team, channel, ts } = o.surface.thread;
  if (!now) {
    sql.exec("INSERT INTO thread (k, org, machine, team, channel, ts, surface, session, epoch, cursor, about) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", o.org, o.machine, team, channel, ts, o.surface.id, o.session, o.epoch, o.seq ?? 0, JSON.stringify(o.about));
    return;
  }
  if (now.org !== o.org || now.thread.team !== team || now.thread.channel !== channel || now.thread.ts !== ts) {
    throw new Error(`this thread writer is ${now.org}'s ${now.thread.channel}/${now.thread.ts}, not ${o.org}'s ${channel}/${ts}`);
  }
  // The machine is the caller's word each time: it is where a loss is reported, not who may write.
  if (now.machine !== o.machine) sql.exec("UPDATE thread SET machine = ? WHERE k = 1", o.machine);
  if (now.session !== o.session) sql.exec("UPDATE thread SET session = ?, surface = ?, epoch = ?, cursor = ?, fold = NULL, about = ? WHERE k = 1", o.session, o.surface.id, o.epoch, o.seq ?? 0, JSON.stringify(o.about));
  else if (o.epoch > now.epoch) sql.exec("UPDATE thread SET epoch = ?, about = ? WHERE k = 1", o.epoch, JSON.stringify(o.about));
  else if (o.epoch === now.epoch) sql.exec("UPDATE thread SET about = ? WHERE k = 1 AND about <> ?", JSON.stringify(o.about), JSON.stringify(o.about));
}

/** Whether a call made under `generation` may be sent: the platform holds the thread, and it has not changed hands since. */
export function holds(sql: Sql, generation: number): boolean {
  const now = read(sql);
  return now !== null && now.holder === "platform" && now.generation === generation;
}

/**
 * Move the cursor and the fold together, in one statement; the epoch only forward. For the feed of `of` alone: a
 * thread that shows another session by now, or changed hands since that feed began, keeps what it has. A fold names
 * what its holder made, and a feed lives until the object next hears of the thread, which may be after the change.
 */
export function advance(tx: Sql, of: Pick<ThreadState, "session" | "generation" | "holder">, at: { epoch: number; cursor: number }, fold: unknown): void {
  tx.exec(
    "UPDATE thread SET cursor = ?, epoch = MAX(epoch, ?), fold = ? WHERE k = 1 AND session = ? AND generation = ? AND holder = ?",
    at.cursor,
    at.epoch,
    fold === null ? null : JSON.stringify(fold),
    of.session,
    of.generation,
    of.holder,
  );
}

export const about = (sql: Sql): ThreadAbout | null => {
  const row = sql.exec<{ about: string }>("SELECT about FROM thread WHERE k = 1")[0];
  return row ? (JSON.parse(row.about) as ThreadAbout) : null;
};

/**
 * A turn was announced (`open`): when, and the seq the fold stood at. The alarm reads the log again until the fold
 * has passed that seq and no turn runs (durable-object.ts `reread`). In `open`'s transaction.
 */
export function mark(sql: Sql, at: number, seq: number): void {
  sql.exec("UPDATE thread SET opened_at = ?, opened_seq = ? WHERE k = 1", Math.floor(at), seq);
}

export const marked = (sql: Sql): { at: number; seq: number } | null => sql.exec<{ at: number; seq: number }>("SELECT opened_at AS at, opened_seq AS seq FROM thread WHERE k = 1")[0] ?? null;
