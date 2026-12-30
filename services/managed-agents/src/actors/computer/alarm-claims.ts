// The Computer's alarm rows are claimed, not deleted, when they come due: a row leaves the table only when its
// handler has returned. An instance lost in the middle of a handler leaves the row and its claim, and the alarm
// comes back for it RECOVER_MS later. So every purpose runs at least once per time it was set for, and a handler
// may run twice. (`owed` is not here: the shared module claims it in its own table, durable/alarms.ts.)

/** How long after a claim the alarm comes back for a handler that has not returned. */
export const RECOVER_MS = 30_000;
/** A handler that threw is due again after a second, then twice as long each time, up to this. */
const RETRY_MAX_MS = 5 * 60_000;

interface Row {
  purpose: string;
  at: number;
  firing: number | null;
  again: number;
}

/** A claim's columns, on a table made before there were any. `again`: the purpose was set while it was claimed. */
export function claimColumns(sql: SqlStorage): void {
  for (const column of ["firing INTEGER", "tries INTEGER NOT NULL DEFAULT 0", "again INTEGER NOT NULL DEFAULT 0"]) {
    try {
      sql.exec(`ALTER TABLE alarms ADD COLUMN ${column}`);
    } catch {
      // Already there.
    }
  }
}

/** Sets a purpose for `at`. Set while claimed, it stays after its handler returns. */
export function setAlarmRow(sql: SqlStorage, purpose: string, at: number): void {
  sql.exec(
    "INSERT INTO alarms (purpose, at) VALUES (?, ?) ON CONFLICT(purpose) DO UPDATE SET at = excluded.at, again = (firing IS NOT NULL)",
    purpose,
    at,
  );
}

export interface ClaimRules {
  /** Claimed elsewhere (`owed`): left as it is. */
  skip(purpose: string): boolean;
  /** No handler: dropped when due. */
  unhandled(purpose: string): boolean;
  /** Its handler is running in this instance now. */
  running(purpose: string): boolean;
}

/**
 * The purposes to run at `now`, each claimed. One whose handler is still running in this instance is never run
 * beside itself: its claim is renewed. A claim whose handler runs nowhere is a lost instance's: the purpose runs
 * again, unless that handler had already set it for later, and then that is all that is owed.
 */
export function claimDue(sql: SqlStorage, now: number, rules: ClaimRules): string[] {
  const due: string[] = [];
  for (const row of [...sql.exec<Row & Record<string, SqlStorageValue>>("SELECT purpose, at, firing, again FROM alarms WHERE at <= ? OR firing IS NOT NULL", now)]) {
    if (rules.skip(row.purpose)) continue;
    if (row.firing !== null && rules.running(row.purpose)) {
      if (row.firing + RECOVER_MS <= now) {
        // Seen every RECOVER_MS for as long as it lasts: a handler that never returns is not silent.
        console.log(JSON.stringify({ level: "warn", event: "computer.alarm_held", purpose: row.purpose, claimed_ms_ago: now - row.firing }));
        sql.exec("UPDATE alarms SET firing = ? WHERE purpose = ?", now, row.purpose);
      }
    } else if (rules.unhandled(row.purpose)) {
      sql.exec("DELETE FROM alarms WHERE purpose = ?", row.purpose);
    } else if (row.firing !== null && row.again && row.at > now) {
      sql.exec("UPDATE alarms SET firing = NULL, again = 0 WHERE purpose = ?", row.purpose);
    } else {
      if (row.firing !== null) console.log(JSON.stringify({ level: "warn", event: "computer.alarm_reclaimed", purpose: row.purpose, claimed_ms_ago: now - row.firing }));
      sql.exec("UPDATE alarms SET firing = ?, again = 0 WHERE purpose = ?", now, row.purpose);
      due.push(row.purpose);
    }
  }
  return due;
}

/** A claimed purpose's handler returned: the row goes, unless the purpose was set meanwhile, and then only the claim goes. */
export function done(sql: SqlStorage, purpose: string): void {
  sql.exec("DELETE FROM alarms WHERE purpose = ? AND firing IS NOT NULL AND again = 0", purpose);
  sql.exec("UPDATE alarms SET firing = NULL, again = 0, tries = 0 WHERE purpose = ?", purpose);
}

/**
 * A claimed purpose's handler threw: due again later, unless it was set meanwhile (that time stands). The attempt
 * that failed, counted from 1, and how long until the next; null when the row is gone (the handler disarmed it).
 */
export function failed(sql: SqlStorage, purpose: string, now: number): { attempt: number; retryInMs: number } | null {
  const row = [...sql.exec<{ at: number; tries: number; again: number }>("SELECT at, tries, again FROM alarms WHERE purpose = ? AND firing IS NOT NULL", purpose)][0];
  if (!row) return null;
  const at = row.again ? row.at : now + Math.min(1_000 * 2 ** row.tries, RETRY_MAX_MS);
  sql.exec("UPDATE alarms SET firing = NULL, again = 0, tries = ?, at = ? WHERE purpose = ?", row.tries + 1, at, purpose);
  return { attempt: row.tries + 1, retryInMs: Math.max(0, at - now) };
}

/** When the one alarm is next wanted: the earliest time set, and for a claimed purpose its recovery deadline. Null: never. */
export function nextAlarm(sql: SqlStorage): number | null {
  return [...sql.exec<{ at: number | null }>("SELECT MIN(CASE WHEN firing IS NULL THEN at ELSE firing + ? END) AS at FROM alarms", RECOVER_MS)][0]?.at ?? null;
}
