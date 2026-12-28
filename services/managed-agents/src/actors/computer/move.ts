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
  /** Persisted before thawing: this arriving object is being taken back, so a copy still running in it must not go live. */
  back?: boolean;
  /** On the new, live object: the old name, while that object still holds the rows as they were (`moveForgetOld`). */
  holdsOld?: string | null;
}

/** The copy's read side, as the new object calls it on the old. */
export interface MoveSource {
  moveFreeze(to: string, attempt: number): Promise<"frozen" | "already">;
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
  /** Born under the new name. No old rows need copying or purging. */
  settled: boolean;
  /** When this frozen object's copied rows were deleted (`moveEmpty`); after it there is no way back. */
  emptiedAt: number | null;
  arrival: Arrival | null;
  storedBytes: number;
}

const PAGE_BYTES = 8 * 1024 * 1024;
/** How long a frozen object keeps its rows: the one whole copy of the organization as it was, should the new object prove wrong. */
export const EMPTY_AFTER_MS = 7 * 24 * 3_600_000;
const FREEZE_TRIES = 4;
/**
 * An arriving object looks at its own move this often (its platform alarm; it has no other while it
 * arrives): a copy whose instance died, or whose asker gave up, is asked for again, and after
 * `WATCH_RESUMES` of those it is taken back. Nobody has to notice that an organization answers nowhere.
 */
export const WATCH_MS = 30_000;
export const WATCH_RESUMES = 2;
const WATCH_MAX_MS = 5 * 60_000;
/** A deletion that could not empty the old copy at once is tried again this soon, then twice as late each time, up to the cap. */
export const FORGET_RETRY_MS = 60_000;
const FORGET_RETRY_MAX_MS = 3_600_000;

const read = (sql: SqlStorage, key: string): string | null => {
  const row = [...sql.exec<{ value: string }>("SELECT value FROM _move WHERE key = ?", key)][0];
  return row ? row.value : null;
};
const write = (sql: SqlStorage, key: string, value: string) =>
  void sql.exec("INSERT INTO _move (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);

/**
 * Read at construction, before anything else touches storage. An object with no table never existed
 * before this instance: under an old name (`rule` is its rule's name) that is stored, `madeEmpty`, for the
 * new-named object to ask about (`moveInUse`). Under the rule's name (`old` is its old one) the object is
 * `asking` until something stored says whose the organization is: a pointer or an arrival under way, the
 * arrival of a move, or the old object's answer that it holds none (`settled`, `movePointBack`). Having
 * tables says nothing: a status read, or a move refused or taken back, makes this object and leaves it
 * empty, and taken as the real one it would start the organization a second time.
 */
export function moveState(sql: SqlStorage, rule: string | null = null, old: string | null = null): MoveState & { asking: boolean } {
  const made = ![...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' LIMIT 1")].length;
  sql.exec("CREATE TABLE IF NOT EXISTS _move (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  if (made && rule) write(sql, "madeEmpty", "1");
  const state = { back: !!read(sql, "takingBack"), movedTo: read(sql, "movedTo"), arrivingFrom: read(sql, "arrivingFrom"), holdsOld: read(sql, "oldEmptied") ? null : read(sql, "arrivedFrom") };
  const asking = !!old && !state.movedTo && !state.arrivingFrom && !read(sql, "arrivedFrom") && !read(sql, "settled");
  return { ...state, asking };
}

/**
 * The old-named object, asked by the new-named one as that is made: is an organization here that has not
 * gone to `to`? An object that existed before the rule came first always is. One made empty since, and
 * still unused (`unused`), never held an organization: it freezes towards `to` here and now, as a move
 * freezes it (stored, then the instance aborted, so a call that was on its way in cannot write after),
 * and asked again answers no. So no organization starts under an old name.
 */
export async function moveInUse(ctx: DurableObjectState, state: MoveState, to: string, unused: () => boolean): Promise<boolean> {
  const sql = ctx.storage.sql;
  if (state.movedTo) return state.movedTo !== to;
  if (state.arrivingFrom || !read(sql, "madeEmpty") || !unused()) return true;
  await ctx.blockConcurrencyWhile(async () => {
    write(sql, "movedTo", to);
    write(sql, "frozenAt", String(Date.now()));
    state.movedTo = to;
    await ctx.storage.deleteAlarm();
    await ctx.storage.sync();
    ctx.abort("computer moved");
  });
  return false;
}

/**
 * A new-named object made just now points at the old one if that is in use (`inUse` asks it on a fresh
 * stub: the old object aborts its instance when it freezes, which fails the call that asked), until the
 * organization is moved; told it is not, that is stored (`settled`) and never asked again. Runs before the
 * object takes its first call, and again at the next construction if the old object did not answer:
 * until it has, this one serves nothing.
 */
export async function movePointBack(ctx: DurableObjectState, state: MoveState, old: string, inUse: () => Promise<boolean>): Promise<void> {
  const sql = ctx.storage.sql;
  let used = false;
  if (!state.movedTo && !state.arrivingFrom) {
    for (let tries = 1; ; tries++) {
      try {
        used = await inUse();
        break;
      } catch (error) {
        if (tries >= 3) throw error;
      }
    }
  }
  if (used) {
    write(sql, "movedTo", old);
    state.movedTo = old;
  } else if (!state.movedTo && !state.arrivingFrom) write(sql, "settled", "1");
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
export function behindTheDoor<T extends object>(prototype: T, state: (self: T) => MoveState | undefined, open: readonly string[], forgot: (self: T) => void): void {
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
        if (!now?.holdsOld) return method.apply(this, args);
        // The old object still holds the rows as they were: something a person deleted here is deleted there at once.
        const result = method.apply(this, args);
        if (result instanceof Promise) void result.then(() => forgot(this), () => forgot(this));
        else forgot(this);
        return result;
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
export async function moveFreeze(ctx: DurableObjectState, state: MoveState, to: string, attempt: number): Promise<"frozen" | "already"> {
  if (state.movedTo) {
    if (state.movedTo !== to) throw new Error(`${MOVED}${state.movedTo}`);
    return "already";
  }
  if (state.arrivingFrom) throw new Error(ARRIVING);
  // A freeze that was on its way when its move was taken back lands after the thaw: refused, or the two
  // objects would point at each other.
  if (attempt <= Number(read(ctx.storage.sql, "thawedThrough") ?? 0)) throw new Error("move: taken back");
  // Keep I/O completions from earlier calls out of the interval between the freeze and abort.
  // They may still hold direct references to the session store rather than calling a wrapped method.
  await ctx.blockConcurrencyWhile(async () => {
    write(ctx.storage.sql, "movedTo", to);
    write(ctx.storage.sql, "frozenAttempt", String(attempt));
    write(ctx.storage.sql, "frozenAt", String(Date.now()));
    state.movedTo = to;
    await ctx.storage.deleteAlarm();
    for (const socket of ctx.getWebSockets()) socket.close(4012, "moved");
    await ctx.storage.sync();
    ctx.abort("computer moved");
  });
  return "frozen";
}

/**
 * A frozen object's rows deleted, the quiet period after its freeze over and the new object live (`live`
 * asks it). What stays is `_move`: the object goes on answering `moved` until the deploy that stops asking
 * the old name, after which it is destroyed. Asked again, it answers the time it was emptied.
 */
export async function moveEmpty(ctx: DurableObjectState, state: MoveState, live: () => Promise<boolean>, atOnce = false, now = Date.now()): Promise<number> {
  const sql = ctx.storage.sql;
  if (!state.movedTo) throw new Error("move: not frozen");
  const emptied = read(sql, "emptiedAt");
  if (emptied) return Number(emptied);
  const frozenAt = Number(read(sql, "frozenAt") ?? now);
  if (!atOnce && now - frozenAt < EMPTY_AFTER_MS) throw new Error(`move: frozen ${Math.floor((now - frozenAt) / 3_600_000)} h ago, emptied after ${EMPTY_AFTER_MS / 3_600_000} h`);
  if (!(await live())) throw new Error("move: the new object is not live");
  // A retry must never see a completed marker for a partial cleanup.
  ctx.storage.transactionSync(() => {
    clearCopy(sql);
    write(sql, "emptiedAt", String(now));
  });
  return now;
}

/** Leave only the routing and attempt records. Also used when abandoning a partial copy. */
function clearCopy(sql: SqlStorage): void {
  for (const table of moveTables(sql)) sql.exec(`DELETE FROM ${quoted(table.name)}`);
}

// What a person deletes: a secret, a key, a link, a person, a setting. `WHEN` leaves out what the object
// drops by itself (a session's secrets after their time, the host-dial marks). An expired link dropped at
// the next mint counts as a person's: the old copy then goes early, which loses nothing but the spare.
const FORGET: Record<string, string> = {
  secrets: "OLD.scope != 'session'",
  settings: "OLD.key NOT IN ('dialMisses', 'hostAwaitedAt')",
  connection_links: "1",
  org_model_fallbacks: "1",
  wire_keys: "1",
  people: "1",
  dashboard_members: "1",
};

// A credential replaced in place counts as deleted: the value before it must not stay in the old object.
// Table: the column that holds it, and which rows. Not here: `org_model_fallbacks.sealed`, which only the
// object's own token refresh updates (a person's replacement there deletes the row, which `FORGET` sees),
// and `connection_links`, whose token is never replaced.
const REPLACED: Record<string, [column: string, when: string]> = {
  secrets: ["sealed", "1"],
  wire_keys: ["hash", "1"],
  settings: ["value", "(OLD.key GLOB '*Sealed' OR OLD.key GLOB '*Token')"],
};

/**
 * A store can await another service between its write and the RPC returning. Check the
 * trigger before that await, while the alarm can still commit with the write. Only the
 * stores watched below use this, and only while the old copy exists.
 */
export function watchedStore(sql: SqlStorage, changed: () => void): SqlStorage {
  const exec = (query: string, ...values: unknown[]) => {
    const rows = sql.exec(query, ...values);
    if (rows.rowsWritten) changed();
    return rows;
  };
  return new Proxy(sql, {
    get(target, key) {
      if (key === "exec") return exec;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** At go-live: from here a deletion or a replacement the two lists name leaves a mark, which the door's wrapper acts on. */
function forgetWatch(sql: SqlStorage): void {
  const tables = new Set(moveTables(sql).map((table) => table.name));
  const mark = "BEGIN INSERT OR REPLACE INTO _move (key, value) VALUES ('forget', '1'); END";
  for (const [table, when] of Object.entries(FORGET)) {
    if (tables.has(table)) sql.exec(`CREATE TRIGGER IF NOT EXISTS _move_forget_${table} AFTER DELETE ON ${quoted(table)} WHEN ${when} ${mark}`);
  }
  for (const [table, [column, when]] of Object.entries(REPLACED)) {
    if (tables.has(table)) sql.exec(`CREATE TRIGGER IF NOT EXISTS _move_forget_${table}_replaced AFTER UPDATE OF ${quoted(column)} ON ${quoted(table)} WHEN OLD.${quoted(column)} IS NOT NEW.${quoted(column)} AND ${when} ${mark}`);
  }
}

/**
 * The arriving object's alarm found its move not running: what it does about it, and when it looks again.
 * Counted in storage, so instances that die one after another still reach the take-back. A take-back that
 * was begun is only ever finished (`back`): the old object may already be in use again.
 */
export function moveWatch(sql: SqlStorage, state: MoveState): { act: "resume" | "back"; tries: number; again: number } {
  const tries = Number(read(sql, "watched") ?? 0) + 1;
  write(sql, "watched", String(tries));
  return { act: state.back || tries > WATCH_RESUMES ? "back" : "resume", tries, again: Math.min(WATCH_MS * 2 ** (tries - 1), WATCH_MAX_MS) };
}

/** How long after a failed emptying of the old copy the next one is tried; counted in storage. */
export function moveForgetRetry(sql: SqlStorage): number {
  const tries = Number(read(sql, "forgetTries") ?? 0) + 1;
  write(sql, "forgetTries", String(tries));
  return Math.min(FORGET_RETRY_MS * 2 ** (tries - 1), FORGET_RETRY_MAX_MS);
}

/** Whether something a person deleted since go-live is still in the old object. */
export const moveForgot = (sql: SqlStorage): boolean => read(sql, "forget") !== null;

/**
 * On the new object: the old one's rows are deleted (`empty` asks it; `moveEmpty` there), and this one stops
 * watching for deletions. Asked again, it answers when.
 */
export async function moveForgetOld(ctx: DurableObjectState, state: MoveState, empty: (old: string) => Promise<number>): Promise<number> {
  const sql = ctx.storage.sql;
  const done = read(sql, "oldEmptied");
  if (done) return Number(done);
  const old = read(sql, "arrivedFrom");
  if (!old) throw new Error("move: nothing arrived here");
  const at = await empty(old);
  ctx.storage.transactionSync(() => {
    for (const trigger of [...sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 13) = '_move_forget_'")]) sql.exec(`DROP TRIGGER ${quoted(trigger.name)}`);
    sql.exec("DELETE FROM _move WHERE key IN ('forget', 'forgetTries')");
    sql.exec("DELETE FROM alarms WHERE purpose = 'forget'");
    write(sql, "oldEmptied", String(at));
  });
  state.holdsOld = null;
  return at;
}

/** A freeze taken back, before the new object went live: the old object is in use again. */
export async function moveThaw(ctx: DurableObjectState, state: MoveState, attempt: number): Promise<void> {
  const sql = ctx.storage.sql;
  if (read(sql, "emptiedAt")) throw new Error("move: emptied, no way back");
  // A retry of an earlier back request can arrive after a newer freeze.
  if (attempt < Number(read(sql, "frozenAttempt") ?? 0)) return;
  // Stored whether or not this object is frozen yet: the freeze of this attempt, if still on its way, is refused.
  if (attempt > Number(read(sql, "thawedThrough") ?? 0)) write(sql, "thawedThrough", String(attempt));
  if (!state.movedTo) return;
  sql.exec("DELETE FROM _move WHERE key IN ('movedTo', 'frozenAt', 'frozenAttempt')");
  // Keep refusing in memory until the abort. A call admitted during sync could be lost.
  // Freezing cancelled the physical alarm. Reconcile the host and all stored due times on restart.
  await ctx.storage.setAlarm(Date.now() + 200);
  await ctx.storage.sync();
  ctx.abort("computer thawed");
}

/**
 * A move taken back before the new object went live. Callers that were already sent here must find
 * their way back, so this object does not become empty and usable: it points at the old one, which
 * is thawed first.
 */
export async function moveBack(ctx: DurableObjectState, state: MoveState, thaw: (attempt: number) => Promise<void>): Promise<"back" | "already"> {
  const from = state.arrivingFrom;
  // Asked again after its own abort failed the call that asked: already pointing back, nothing left to do.
  if (!from && state.movedTo && !read(ctx.storage.sql, "arrivedFrom")) return "already";
  // Storage owns the cutover. The instance deliberately still refuses calls until it aborts.
  if (!from || read(ctx.storage.sql, "arrivedFrom")) throw new Error("move: not arriving");
  // Before the old object is thawed: a copy running in this same instance stops at its next step instead of
  // going live beside an old object that is in use again. The caller aborts the instance when this returns.
  state.back = true;
  write(ctx.storage.sql, "takingBack", "1");
  await thaw(Number(read(ctx.storage.sql, "attempt") ?? 0));
  const sql = ctx.storage.sql;
  ctx.storage.transactionSync(() => {
    sql.exec("DELETE FROM _move WHERE key IN ('arrivingFrom', 'watched') OR key LIKE 'cursor:%' OR key LIKE 'done:%'");
    clearCopy(sql);
    sql.exec("DELETE FROM _move WHERE key = 'takingBack'");
    write(sql, "movedTo", from);
  });
  state.arrivingFrom = null;
  state.movedTo = from;
  await ctx.storage.sync();
  return "back";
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
  again = false,
): Promise<Arrival> {
  const sql = ctx.storage.sql;
  const started = Date.now();
  if (state.back) throw new Error("move: taken back");
  if (read(sql, "arrivedFrom")) return { outcome: "already", pages: 0, rows: 0, ms: 0 };
  if (state.movedTo && state.movedTo !== from) throw new Error(`${MOVED}${state.movedTo}`);
  // The same asking, made again after a failure, finds its move taken back in between: it must not redo it
  // (seen on a real host: the retry of the call the take-back failed moved the organization after all).
  if (state.movedTo && again) throw new Error("move: taken back");
  if (state.movedTo) {
    // A move taken back and asked for anew: this object stops pointing at the old one and starts over.
    sql.exec("DELETE FROM _move WHERE key IN ('movedTo', 'frozenAt', 'emptiedAt')");
    state.movedTo = null;
  }
  if (!state.arrivingFrom) {
    // Marked, and stored, before the old object freezes: nothing may land on an empty new object.
    // Each asking is an attempt with a number above the last: the old object refuses the freeze of one taken back.
    write(sql, "attempt", String(Math.max(Date.now(), Number(read(sql, "attempt") ?? 0) + 1)));
    write(sql, "arrivingFrom", from);
    sql.exec("DELETE FROM _move WHERE key = 'watched'");
    state.arrivingFrom = from;
    await ctx.storage.setAlarm(Date.now() + WATCH_MS);
    await ctx.storage.sync();
  } else if (state.arrivingFrom !== from) throw new Error(ARRIVING);
  // An arrival from before the watch, or one whose alarm was lost: watched from here.
  else if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + WATCH_MS);

  const attempt = Number(read(sql, "attempt") ?? 0);
  for (let tries = 1; ; tries++) {
    if (state.back) throw new Error("move: taken back");
    try {
      await source().moveFreeze(self, attempt);
      break;
    } catch (error) {
      // The old object's abort fails the call that asked for it: asked again, it answers "already".
      // A refusal leaves the old object in use. A caller can still remember this name from a prior attempt.
      // Anything else leaves it unknown whether the freeze took: this one stays arriving, and the
      // move is asked for again or taken back (`moveBack`).
      const refused = (error instanceof Error ? error.message : String(error)).includes("move: ");
      if (!refused && tries < FREEZE_TRIES) continue;
      if (refused && !state.back) {
        ctx.storage.transactionSync(() => {
          sql.exec("DELETE FROM _move WHERE key = 'arrivingFrom'");
          write(sql, "movedTo", from);
        });
        state.arrivingFrom = null;
        state.movedTo = from;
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
  const arrival: Arrival = { outcome: "live", pages, rows: copied, ms: Date.now() - started };
  ctx.storage.transactionSync(() => {
    sql.exec("DELETE FROM _move WHERE key IN ('arrivingFrom', 'watched') OR key LIKE 'cursor:%' OR key LIKE 'done:%'");
    // A crash after this commit must leave the same answer as a completed RPC.
    write(sql, "arrival", JSON.stringify(arrival));
    write(sql, "arrivedFrom", from);
    write(sql, "arrivedAt", String(Date.now()));
    forgetWatch(sql);
  });
  // In memory this instance stays arriving, and so refuses every call, until its caller aborts it: what it
  // holds was built from an empty object, and a call let in now would run on that.
  await arm();
  await ctx.storage.sync();
  return arrival;
}
