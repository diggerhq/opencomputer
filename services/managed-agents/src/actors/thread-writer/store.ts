// The thread writer's storage: one row (contract.ts `ThreadState`). The owed calls are the shared outbox's.

import { dispatchTable } from "../../durable/dispatch.js";
import type { Sql } from "../../durable/sql.js";
import { askedTable } from "./asked.js";
import type { SlackThread, ThreadAbout, ThreadHolder, ThreadOpen, ThreadState } from "./contract.js";
import { goneTable } from "./lost.js";

export const STEPS: ((sql: Sql) => void)[] = [
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS thread (
      k INTEGER PRIMARY KEY CHECK (k = 1),
      org TEXT NOT NULL, machine TEXT NOT NULL, opened_at INTEGER NOT NULL DEFAULT 0, opened_seq INTEGER NOT NULL DEFAULT 0, team TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, surface TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, holder TEXT NOT NULL DEFAULT 'runner',
      session TEXT NOT NULL, epoch INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, fold TEXT, about TEXT NOT NULL)`);
  },
  dispatchTable,
  goneTable,
  (sql) => sql.exec("CREATE TABLE retired (k INTEGER PRIMARY KEY CHECK (k = 1))"),
  (sql) => sql.exec("ALTER TABLE thread ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 0"),
  (sql) => sql.exec("ALTER TABLE thread ADD COLUMN opened_turn TEXT"),
  // Whose app writes here: null for the main one. A direct message as a whole has '' for its `ts`.
  (sql) => sql.exec("ALTER TABLE thread ADD COLUMN bot TEXT"),
  askedTable,
];

interface Row {
  org: string;
  machine: string;
  team: string;
  channel: string;
  ts: string;
  bot: string | null;
  generation: number;
  holder: ThreadHolder;
  session: string;
  epoch: number;
  cursor: number;
  fold: string | null;
}

export function read(sql: Sql): ThreadState | null {
  const row = sql.exec<Row>("SELECT org, machine, team, channel, ts, bot, generation, holder, session, epoch, cursor, fold FROM thread WHERE k = 1")[0];
  if (!row) return null;
  const { org, machine, team, channel, ts, bot, generation, holder, session, epoch, cursor } = row;
  return { org, machine, thread: { team, channel, ts: ts || null, ...(bot === null ? {} : { bot }) }, generation, holder, session, epoch, cursor, fold: row.fold === null ? null : JSON.parse(row.fold) };
}

/**
 * Bind the thread to the session about to write in it. The first call names the thread; later ones must agree.
 * - The same session at the same epoch: nothing changes.
 * - A later epoch of the same session: the epoch is kept; the cursor stays, and the feed walks it back to
 *   where the new epoch starts when the log says so.
 * - An earlier epoch: a late call, ignored.
 * - An earlier dispatch than one it took: `late`, and nothing is written. The Computer's outbox can still have a turn's
 *   `open` on its way when the next turn's arrives.
 * - Another session, thread or organization, or a writer that is `retired`: refused, and nothing is written. A writer
 *   is one session's in one thread for good, so a late call never shows one session's words in another's thread.
 * Runs inside the caller's transaction: `open` commits the binding together with whatever else it owes.
 */
export function bind(sql: Sql, o: ThreadOpen): Refused | "late" | undefined {
  if (retired(sql)) return "retired";
  const now = read(sql);
  const { team, channel, ts, bot } = o.surface.thread;
  if (!now) {
    // A bot's runner knows nothing of Slack, so nobody else could write there.
    const holder: ThreadHolder = bot === undefined ? "runner" : "platform";
    sql.exec("INSERT INTO thread (k, org, machine, team, channel, ts, bot, holder, surface, session, epoch, cursor, about, dispatched) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", o.org, o.machine, team, channel, ts ?? "", bot ?? null, holder, o.surface.id, o.session, o.epoch, o.seq ?? 0, JSON.stringify(o.about), o.dispatched);
    return undefined;
  }
  if (now.org !== o.org || !samePlace(now.thread, o.surface.thread)) return "thread";
  if (now.session !== o.session) return "session";
  if (sql.exec("SELECT 1 FROM thread WHERE k = 1 AND dispatched > ?", o.dispatched).length) return "late";
  sql.exec("UPDATE thread SET dispatched = ? WHERE k = 1 AND dispatched < ?", o.dispatched, o.dispatched);
  // The machine is the caller's word each time: it is where a loss is reported, not who may write.
  if (now.machine !== o.machine) sql.exec("UPDATE thread SET machine = ? WHERE k = 1", o.machine);
  if (o.epoch > now.epoch) sql.exec("UPDATE thread SET epoch = ?, about = ? WHERE k = 1", o.epoch, JSON.stringify(o.about));
  else if (o.epoch === now.epoch) sql.exec("UPDATE thread SET about = ? WHERE k = 1 AND about <> ?", JSON.stringify(o.about), JSON.stringify(o.about));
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
 * A turn was announced (`open`): when, and the seq it comes after. The alarm reads the log again until the fold
 * has reached the announced turn (or passed that seq when unnamed) and no turn runs (durable-object.ts `reread`). In `open`'s transaction.
 */
export function mark(sql: Sql, at: number, seq: number, turnId?: string): void {
  sql.exec("UPDATE thread SET opened_at = ?, opened_seq = ?, opened_turn = ? WHERE k = 1", Math.floor(at), seq, turnId ?? null);
}

export const samePlace = (a: SlackThread, b: SlackThread): boolean => a.team === b.team && a.channel === b.channel && a.ts === b.ts && a.bot === b.bot;

export const marked = (sql: Sql) =>
  sql.exec<{ at: number; seq: number; turnId: string | null }>("SELECT opened_at AS at, opened_seq AS seq, opened_turn AS turnId FROM thread WHERE k = 1")[0] ?? null;
