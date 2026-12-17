// A Slack person became a member (work 171, section 4.2, rule 14): what `linkPerson` (work.ts) does
// to the tables of areas and work. They are not feed tables yet, so the walk over `FEED_TIES` does
// not reach them; when they are, this stays for the two things that walk cannot do: a second default
// area, and a `seen` row both subjects have.

import type { Sql } from "../../durable/sql.js";

/** The tables of step 6 whose rows carry an audience. */
const AUDIENCED = ["area", "work", "ask", "seen", "notes"] as const;

/**
 * Re-key `area.owner`, `ask.for_member` and `seen.member` from one subject to the other, and move
 * every `member:<from>` audience with them. When both already have a default area, the one that was
 * `from`'s loses `is_default` and stays as an ordinary area. `version` gives the version of each row
 * changed (`chunked`). The number of rows changed.
 */
export function linkAreas(sql: Sql, from: string, to: string, version: () => number): number {
  if (from === to) return 0;
  const old = `member:${from}`;
  const next = `member:${to}`;
  let rows = 0;
  const each = (table: string, where: string, set: string, ...params: unknown[]): void => {
    for (const row of sql.exec<{ rowid: number }>(`SELECT rowid FROM ${table} WHERE ${where} ORDER BY rowid`, from)) {
      sql.exec(`UPDATE ${table} SET ${set}, version = ? WHERE rowid = ?`, ...params, version(), row.rowid);
      rows += 1;
    }
  };
  // One default area a person: the member's stays the default. Before the owner moves, or the index refuses it.
  if (sql.exec("SELECT 1 FROM area WHERE owner = ? AND is_default = 1", to).length > 0) each("area", "owner = ? AND is_default = 1", "is_default = 0");
  each("area", "owner = ?", "owner = ?", to);
  each("ask", "for_member = ?", "for_member = ?", to);
  // What both had seen keeps the member's row.
  sql.exec("DELETE FROM seen WHERE member = ? AND subject IN (SELECT subject FROM seen WHERE member = ?)", from, to);
  each("seen", "member = ?", "member = ?", to);
  for (const table of AUDIENCED) {
    for (const row of sql.exec<{ rowid: number }>(`SELECT rowid FROM ${table} WHERE audience = ? ORDER BY rowid`, old)) {
      sql.exec(`UPDATE ${table} SET audience = ?, version = ? WHERE rowid = ?`, next, version(), row.rowid);
      rows += 1;
    }
  }
  return rows;
}
