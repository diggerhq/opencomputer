// The copies `turns` reads (work 216 gap 3) and, for each, how many of a window's `calvin_events` rows its materialized
// view should have copied. Read from the views themselves (tinybird/pipes/turn_*_mv.pipe), so the check cannot drift
// from the filters: the view's own SELECT runs over the window's events instead of each insert. Used by the
// `calvin-copies-fill` rule and rendered into tinybird/endpoints/copies_fill.pipe.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const PIPES = path.join(import.meta.dirname, '../tinybird/pipes');

export const COPIES = readdirSync(PIPES)
  .filter((f) => /^turn_.*_mv\.pipe$/.test(f))
  .sort()
  .map((f) => {
    const text = readFileSync(path.join(PIPES, f), 'utf8');
    const copy = text.match(/^DATASOURCE (\w+)$/m)?.[1];
    const sql = text.match(/^SQL >\n([\s\S]*?)\n(?=TYPE materialized)/m)?.[1].trim();
    if (!copy || !sql || (sql.match(/\bFROM calvin_events\b/g) ?? []).length !== 1 || !/\bevent_id\b/.test(sql)) {
      throw new Error(`copies.mjs: cannot read ${f}: expected one SELECT … FROM calvin_events with event_id, into a DATASOURCE`);
    }
    // The copy's time column: `occurred_at`, or what the view renames it to.
    const time = sql.match(/\boccurred_at AS (\w+)/)?.[1] ?? 'occurred_at';
    return { copy, time, view: sql.replace(/\s+/g, ' ') };
  });

/** One row per copy and hour of `occurred_at` in the window `where` (on `occurred_at`): `source`, distinct event ids the
 *  view selects from `calvin_events`; `copied`, distinct event ids the copy holds. */
export const fillSql = (where) =>
  COPIES.map(
    ({ copy, time, view }) => `SELECT '${copy}' AS copy, s.hour AS hour, s.n AS source, ifNull(c.n, 0) AS copied FROM
  (SELECT toStartOfHour(${time}) AS hour, uniqExact(event_id) AS n FROM (${view.replace(
    'FROM calvin_events',
    `FROM (SELECT * FROM calvin_events WHERE ${where})`,
  )}) GROUP BY hour) AS s
  LEFT JOIN (SELECT toStartOfHour(${time}) AS hour, uniqExact(event_id) AS n FROM ${copy} WHERE ${where.replaceAll('occurred_at', time)} GROUP BY hour) AS c
  ON c.hour = s.hour`,
  ).join('\nUNION ALL\n');
