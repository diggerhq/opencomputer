// Many timers on an actor's one alarm (spec 36.7, D21): named due times folded into a single setAlarm.
// A claimed purpose keeps the alarm armed until its handler returns, so an instance lost mid-handler
// is not the end of it: the purpose runs again in the next instance.

import type { Sql } from "./sql.js";

/** A purpose that failed is due again after a second, then twice as long each time it fails again, up to this. */
const RETRY_MAX_MS = 5 * 60_000;

/**
 * How long a claimed purpose may go without its handler returning before the alarm comes back for it.
 * A handler that is still running in this instance is left alone and given this long again; one whose
 * instance is gone (the claim is all that is left of it) runs again.
 */
export const RECOVER_MS = 30_000;

/** How many handlers of each purpose are running in this instance, per object: lost with the instance, as the handlers are. */
const running = new WeakMap<Sql, Map<string, { runs: number; ok: boolean }>>();
const live = (sql: Sql): Map<string, { runs: number; ok: boolean }> => running.get(sql) ?? running.set(sql, new Map()).get(sql)!;

interface Row {
  purpose: string;
  at: number | null;
  firing: number | null;
}
const rows = (sql: Sql) => sql.exec<Row>("SELECT purpose, at, firing FROM _alarm");

/**
 * The one alarm, for the earliest of: a time a purpose is set for, and the recovery deadline of every
 * claimed purpose, a fixed `RECOVER_MS` after its claim. Nothing claimed, nothing set: no alarm.
 */
const rearm = (sql: Sql) => {
  let next: number | null = null;
  for (const row of rows(sql)) {
    if (row.at !== null) next = Math.min(next ?? row.at, row.at);
    if (row.firing !== null) next = Math.min(next ?? row.firing + RECOVER_MS, row.firing + RECOVER_MS);
  }
  sql.arm(next);
};

export const alarms = {
  /**
   * A new instance of the object: a purpose still claimed was claimed by an instance that is gone,
   * so its handler is not running anywhere. The alarm is armed for now. One read when nothing is claimed.
   */
  recover(sql: Sql, now: number): void {
    if (sql.exec("SELECT 1 FROM _alarm WHERE firing IS NOT NULL LIMIT 1").length === 0) return;
    sql.exec("UPDATE _alarm SET firing = MIN(firing, ?) WHERE firing IS NOT NULL", Math.floor(now) - RECOVER_MS);
    rearm(sql);
  },
  /** Fire `purpose` at `at`; when it is already set, the earlier of the two. */
  set(sql: Sql, purpose: string, at: number): void {
    sql.exec(
      "INSERT INTO _alarm (purpose, at) VALUES (?, ?) ON CONFLICT(purpose) DO UPDATE SET at = MIN(COALESCE(at, excluded.at), excluded.at)",
      purpose,
      Math.floor(at),
    );
    rearm(sql);
  },
  /** `purpose`, when it is set for later than `at`, at `at` instead. One that is not set, or is firing, is left: nothing is armed by this. */
  sooner(sql: Sql, purpose: string, at: number): void {
    const set = sql.exec<{ at: number | null }>("SELECT at FROM _alarm WHERE purpose = ?", purpose)[0]?.at;
    if (set != null && set > at) alarms.set(sql, purpose, at);
  },
  clear(sql: Sql, purpose: string): void {
    sql.exec("DELETE FROM _alarm WHERE purpose = ?", purpose);
    sql.exec("DELETE FROM _alarm_failed WHERE purpose = ?", purpose);
    rearm(sql);
  },
  /**
   * The purposes to run at `now`, each claimed (`firing` is the time of the claim), and the alarm
   * re-armed. A purpose stays claimed (it is returned again) until `done` is called for it; `run`
   * does both. One whose handler is running in this instance (only where an actor does not await `run`
   * in its `alarm()`) is returned again when it was set again and that is due, as any purpose is: it is
   * not returned for its claim, which is renewed at its deadline.
   */
  due(sql: Sql, now: number): string[] {
    const busy = live(sql);
    const due: { purpose: string; since: number }[] = [];
    for (const row of rows(sql)) {
      if (row.at !== null && row.at <= now) {
        sql.exec("UPDATE _alarm SET firing = ?, at = NULL WHERE purpose = ?", Math.floor(now), row.purpose);
        due.push({ purpose: row.purpose, since: row.firing ?? row.at });
      } else if (row.firing !== null && busy.has(row.purpose)) {
        if (row.firing + RECOVER_MS <= now) sql.exec("UPDATE _alarm SET firing = ? WHERE purpose = ?", Math.floor(now), row.purpose);
      } else if (row.firing !== null) {
        sql.exec("UPDATE _alarm SET firing = ? WHERE purpose = ?", Math.floor(now), row.purpose);
        due.push({ purpose: row.purpose, since: row.firing });
      }
      // A handler that did not return and is running nowhere: an instance lost mid-handler, or one stranded before there was a deadline.
      if (row.firing !== null && !busy.has(row.purpose)) console.log(JSON.stringify({ level: "warn", event: "alarm.reclaimed", purpose: row.purpose, claimed_ms_ago: Math.floor(now) - row.firing }));
    }
    rearm(sql);
    return due.sort((a, b) => a.since - b.since || (a.purpose < b.purpose ? -1 : 1)).map((row) => row.purpose);
  },
  /** A due purpose's handler returned. Failed: due again (`RETRY_MAX_MS`), unless it is set sooner. */
  done(sql: Sql, purpose: string, ok: boolean, now: number): void {
    if (ok) {
      sql.exec("UPDATE _alarm SET firing = NULL WHERE purpose = ?", purpose);
      sql.exec("DELETE FROM _alarm WHERE purpose = ? AND at IS NULL", purpose);
      sql.exec("DELETE FROM _alarm_failed WHERE purpose = ?", purpose);
      rearm(sql);
    } else {
      sql.exec("UPDATE _alarm SET firing = NULL WHERE purpose = ?", purpose);
      const { tries } = sql.exec<{ tries: number }>("INSERT INTO _alarm_failed (purpose, tries) VALUES (?, 1) ON CONFLICT(purpose) DO UPDATE SET tries = tries + 1 RETURNING tries", purpose)[0]!;
      alarms.set(sql, purpose, now + Math.min(1_000 * 2 ** (tries - 1), RETRY_MAX_MS));
    }
  },
  /**
   * An actor's whole `alarm()`: every due purpose's handler, each on its own, so one that throws
   * delays only itself. A handler that wants to run again calls `set`. A purpose with no handler is dropped.
   * A purpose set again and due while its handler still runs (a `run` nobody awaited) is run again beside it,
   * and is done when the last of its handlers returns: failed, if any of them did.
   */
  async run(sql: Sql, now: number, handlers: Record<string, () => void | Promise<void>>, failed?: (purpose: string, error: unknown) => void): Promise<void> {
    const busy = live(sql);
    const due = alarms.due(sql, now);
    for (const purpose of due) {
      const state = busy.get(purpose) ?? busy.set(purpose, { runs: 0, ok: true }).get(purpose)!;
      state.runs += 1;
    }
    await Promise.all(
      due.map(async (purpose) => {
        const state = busy.get(purpose)!;
        const handler = handlers[purpose];
        try {
          await handler?.();
        } catch (error) {
          state.ok = false;
          failed?.(purpose, error);
        }
        state.runs -= 1;
        if (state.runs > 0) return;
        busy.delete(purpose);
        if (!handler) return alarms.clear(sql, purpose);
        alarms.done(sql, purpose, state.ok, Date.now());
      }),
    );
  },
};
