// A Computer moved under a new name (design 029, "Moving existing session objects beside the hosts").
// A Durable Object stays where it was first made, so an object made far from the hosts is moved by
// making a new one beside them and copying its tables. Three states, stored in `_move`, a table the
// copy never carries:
//   frozen   (`movedTo`)       the old object: everything is refused with `moved`, but the copy's reads.
//   arriving (`arrivingFrom`)  the new object while it pulls: everything is refused with `arriving`.
//   neither                    an object in use.
// The new object drives the whole move (`arrive`): it marks itself arriving, freezes the old one,
// pulls its tables in pages with a stored cursor, and goes live in one transaction. Both ends abort
// their instance once the state is stored, so nothing in memory outlives it: in-flight continuations
// of the old object are dropped, and the new one is built again from the copied tables.

import { ARRIVING, MOVED } from "../../computer-moved.js";

export { ARRIVING, MOVED };

export interface MoveState {
  movedTo: string | null;
  arrivingFrom: string | null;
  /** In memory only: this arriving object is being taken back, so a copy still running in it must not go live. */
  back?: boolean;
}

/** The copy's read side, as the new object calls it on the old. */
export interface MoveSource {
  moveFreeze(to: string): Promise<"frozen" | "already">;
  moveTables(): Promise<MoveTable[]>;
  movePage(table: string, after: number, maxBytes: number): Promise<MovePage>;
}
export interface MoveTable {
  name: string;
  columns: string[];
}
export interface MovePage {
  /** Each row: its rowid, then its columns in `moveTables` order. */
  rows: unknown[][];
  done: boolean;
}
export interface Arrival {
  outcome: "live" | "already";
  pages: number;
  rows: number;
  ms: number;
}

/** What an object says of itself in a move. `asked`: a move to that name was asked for on this, the old, object. */
export interface MoveStatus extends MoveState {
  asked: string | null;
  /** When this frozen object's copied rows were deleted (`moveEmpty`); after it there is no way back. */
  emptiedAt: number | null;
  arrival: Arrival | null;
  storedBytes: number;
}

const PAGE_BYTES = 8 * 1024 * 1024;
/** How long a frozen object keeps its rows: the one whole copy of the organization as it was, should the new object prove wrong. */
export const EMPTY_AFTER_MS = 7 * 24 * 3_600_000;
const FREEZE_TRIES = 4;

const read = (sql: SqlStorage, key: string): string | null => {
  const row = [...sql.exec<{ value: string }>("SELECT value FROM _move WHERE key = ?", key)][0];
  return row ? row.value : null;
};
const write = (sql: SqlStorage, key: string, value: string) =>
  void sql.exec("INSERT INTO _move (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);

/** Read at construction, before anything else touches storage. */
export function moveState(sql: SqlStorage): MoveState {
  sql.exec("CREATE TABLE IF NOT EXISTS _move (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  return { movedTo: read(sql, "movedTo"), arrivingFrom: read(sql, "arrivingFrom") };
}

/** The door: throws for an object that is frozen or still arriving. */
export function door(state: MoveState): void {
  if (state.movedTo) throw new Error(`${MOVED}${state.movedTo}`);
  if (state.arrivingFrom) throw new Error(ARRIVING);
}

/**
 * Every method of the class passes the door first, the ones in `open` excepted: one place, so a
 * method added later is behind it without anyone remembering. Private helpers are wrapped too,
 * which costs a comparison and keeps a continuation that survived from doing anything.
 */
export function behindTheDoor<T extends object>(prototype: T, state: (self: T) => MoveState | undefined, open: readonly string[]): void {
  for (const name of Object.getOwnPropertyNames(prototype)) {
    if (name === "constructor" || open.includes(name)) continue;
    const described = Object.getOwnPropertyDescriptor(prototype, name);
    if (!described || typeof described.value !== "function") continue;
    const method = described.value as (...args: unknown[]) => unknown;
    Object.defineProperty(prototype, name, {
      ...described,
      value: function (this: T, ...args: unknown[]) {
        const now = state(this);
        if (now) door(now);
        return method.apply(this, args);
      },
    });
  }
}

/** The tables a copy carries: all but SQLite's own, the platform's and `_move`. */
export function moveTables(sql: SqlStorage): MoveTable[] {
  const names = [...sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")]
    .map((row) => row.name)
    .filter((name) => name !== "_move" && !name.startsWith("_cf_") && (!name.startsWith("sqlite_") || name === "sqlite_sequence"));
  return names.map((name) => ({
    name,
    columns: [...sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${name.replaceAll("'", "''")}') ORDER BY cid`)].map((row) => row.name),
  }));
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const sized = (value: unknown) => (value instanceof ArrayBuffer ? value.byteLength : value === null ? 1 : String(value).length);

/** One page of a frozen object's table, in rowid order. Only a frozen object answers: a live one's rows still change. */
export function movePage(sql: SqlStorage, state: MoveState, table: string, after: number, maxBytes: number): MovePage {
  if (!state.movedTo) throw new Error("not frozen");
  const known = moveTables(sql).find((entry) => entry.name === table);
  if (!known) throw new Error(`no table ${table}`);
  const rows: unknown[][] = [];
  let bytes = 0;
  const cursor = sql.exec(`SELECT rowid, ${known.columns.map(quoted).join(", ")} FROM ${quoted(table)} WHERE rowid > ? ORDER BY rowid`, after);
  for (const row of cursor.raw()) {
    const size = row.reduce((sum: number, value) => sum + sized(value), 0);
    if (rows.length && bytes + size > maxBytes) return { rows, done: false };
    rows.push(row);
    bytes += size;
  }
  return { rows, done: true };
}

/**
 * The old object freezes: the state, the platform alarm's deletion and the socket closes are stored
 * before the instance is aborted, because an abort discards writes not yet flushed (seen on the
 * scratch rig: the freeze itself was lost). The abort fails this very call, so the caller asks again
 * on a fresh stub and reads "already".
 */
export async function moveFreeze(ctx: DurableObjectState, state: MoveState, to: string): Promise<"frozen" | "already"> {
  if (state.movedTo) {
    if (state.movedTo !== to) throw new Error(`${MOVED}${state.movedTo}`);
    return "already";
  }
  if (state.arrivingFrom) throw new Error(ARRIVING);
  write(ctx.storage.sql, "movedTo", to);
  write(ctx.storage.sql, "frozenAt", String(Date.now()));
  state.movedTo = to;
  await ctx.storage.deleteAlarm();
  for (const socket of ctx.getWebSockets()) socket.close(4012, "moved");
  await ctx.storage.sync();
  ctx.abort("computer moved");
  return "frozen";
}

/**
 * A frozen object's rows deleted, the quiet period after its freeze over and the new object live (`live`
 * asks it). What stays is `_move`: the object goes on answering `moved` until the deploy that stops asking
 * the old name, after which it is destroyed. Asked again, it answers the time it was emptied.
 */
export async function moveEmpty(ctx: DurableObjectState, state: MoveState, live: () => Promise<boolean>, now = Date.now()): Promise<number> {
  const sql = ctx.storage.sql;
  if (!state.movedTo) throw new Error("move: not frozen");
  const emptied = read(sql, "emptiedAt");
  if (emptied) return Number(emptied);
  const frozenAt = Number(read(sql, "frozenAt") ?? now);
  if (now - frozenAt < EMPTY_AFTER_MS) throw new Error(`move: frozen ${Math.floor((now - frozenAt) / 3_600_000)} h ago, emptied after ${EMPTY_AFTER_MS / 3_600_000} h`);
  if (!(await live())) throw new Error("move: the new object is not live");
  // Stored first: from here the object cannot be thawed, whether or not every table is yet empty.
  write(sql, "emptiedAt", String(now));
  await ctx.storage.sync();
  for (const table of moveTables(sql)) sql.exec(`DELETE FROM ${quoted(table.name)}`);
  return now;
}

/** A freeze taken back, before the new object went live: the old object is in use again. */
export async function moveThaw(ctx: DurableObjectState, state: MoveState): Promise<void> {
  if (read(ctx.storage.sql, "emptiedAt")) throw new Error("move: emptied, no way back");
  ctx.storage.sql.exec("DELETE FROM _move WHERE key IN ('movedTo', 'frozenAt')");
  state.movedTo = null;
  await ctx.storage.sync();
  ctx.abort("computer thawed");
}

/**
 * A move taken back before the new object went live. Callers that were already sent here must find
 * their way back, so this object does not become empty and usable: it points at the old one, which
 * is thawed first.
 */
export async function moveBack(ctx: DurableObjectState, state: MoveState, thaw: () => Promise<void>): Promise<void> {
  const from = state.arrivingFrom;
  if (!from) throw new Error("move: not arriving");
  // Before the old object is thawed: a copy running in this same instance stops at its next step instead of
  // going live beside an old object that is in use again. The caller aborts the instance when this returns.
  state.back = true;
  await thaw();
  const sql = ctx.storage.sql;
  ctx.storage.transactionSync(() => {
    sql.exec("DELETE FROM _move WHERE key = 'arrivingFrom' OR key LIKE 'cursor:%' OR key LIKE 'done:%'");
    write(sql, "movedTo", from);
  });
  state.arrivingFrom = null;
  state.movedTo = from;
  await ctx.storage.sync();
}

/**
 * The new object takes the old one's place. Safe to call again after any failure: the cursor is
 * stored with each page, and an object already live answers "already". `source` makes a fresh stub
 * each time, because the old object's abort breaks the stub that asked for it. `arm` runs inside
 * the go-live, with the copied tables in place.
 */
export async function moveArrive(
  ctx: DurableObjectState,
  state: MoveState,
  from: string,
  self: string,
  source: () => MoveSource,
  arm: () => Promise<void>,
): Promise<Arrival> {
  const sql = ctx.storage.sql;
  const started = Date.now();
  if (read(sql, "arrivedFrom")) return { outcome: "already", pages: 0, rows: 0, ms: 0 };
  if (state.movedTo && state.movedTo !== from) throw new Error(`${MOVED}${state.movedTo}`);
  if (state.movedTo) {
    // A move taken back and asked for again: this object stops pointing at the old one and starts over.
    sql.exec("DELETE FROM _move WHERE key IN ('movedTo', 'frozenAt', 'emptiedAt')");
    state.movedTo = null;
  }
  if (!state.arrivingFrom) {
    // Marked, and stored, before the old object freezes: nothing may land on an empty new object.
    write(sql, "arrivingFrom", from);
    state.arrivingFrom = from;
    await ctx.storage.sync();
  } else if (state.arrivingFrom !== from) throw new Error(ARRIVING);

  for (let tries = 1; ; tries++) {
    // A freeze already on its way when a take-back thaws the old object can land after the thaw: the two
    // then point at each other, and asking for the move again (or taking it back again) settles it.
    if (state.back) throw new Error("move: taken back");
    try {
      await source().moveFreeze(self);
      break;
    } catch (error) {
      // The old object's abort fails the call that asked for it: asked again, it answers "already".
      // A refusal (`move: …`) leaves the old object in use and nobody was sent here, so this one steps back.
      // Anything else leaves it unknown whether the freeze took: this one stays arriving, and the
      // move is asked for again or taken back (`moveBack`).
      const refused = (error instanceof Error ? error.message : String(error)).includes("move: ");
      if (!refused && tries < FREEZE_TRIES) continue;
      if (refused && !state.back) {
        sql.exec("DELETE FROM _move WHERE key = 'arrivingFrom'");
        state.arrivingFrom = null;
      }
      throw error;
    }
  }

  let pages = 0;
  let copied = 0;
  const tables = await source().moveTables();
  const mine = new Map(moveTables(sql).map((table) => [table.name, table]));
  for (const table of tables) {
    // Same build on both ends, so the same tables; one this build does not have is a reason to stop, not to guess.
    if (!mine.has(table.name)) throw new Error(`move: no table ${table.name} here`);
    if (read(sql, `done:${table.name}`)) continue;
    let after = read(sql, `cursor:${table.name}`);
    if (after === null) sql.exec(`DELETE FROM ${quoted(table.name)}`);
    let cursor = Number(after ?? 0);
    const insert = `INSERT OR REPLACE INTO ${quoted(table.name)} (${table.name === "sqlite_sequence" ? "" : "rowid, "}${table.columns.map(quoted).join(", ")}) VALUES (${table.name === "sqlite_sequence" ? "" : "?, "}${table.columns.map(() => "?").join(", ")})`;
    for (;;) {
      const page = await source().movePage(table.name, cursor, PAGE_BYTES);
      pages++;
      if (state.back) throw new Error("move: taken back");
      ctx.storage.transactionSync(() => {
        for (const [rowid, ...values] of page.rows) {
          if (table.name === "sqlite_sequence") sql.exec(insert, ...values);
          else sql.exec(insert, rowid, ...values);
          cursor = Number(rowid);
          copied++;
        }
        write(sql, `cursor:${table.name}`, String(cursor));
        if (page.done) write(sql, `done:${table.name}`, "1");
      });
      if (page.done) break;
    }
    after = null;
  }

  if (state.back) throw new Error("move: taken back");
  ctx.storage.transactionSync(() => {
    sql.exec("DELETE FROM _move WHERE key = 'arrivingFrom' OR key LIKE 'cursor:%' OR key LIKE 'done:%'");
    write(sql, "arrivedFrom", from);
    write(sql, "arrivedAt", String(Date.now()));
  });
  state.arrivingFrom = null;
  await arm();
  await ctx.storage.sync();
  return { outcome: "live", pages, rows: copied, ms: Date.now() - started };
}
