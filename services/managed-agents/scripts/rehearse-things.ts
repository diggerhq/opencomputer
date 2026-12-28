// Rehearse the step that makes tracks threads with parents (work 174 5.1) on a copy of an Org's store,
// and print the checks of 5.2 as PASS or FAIL with counts.
//
//   npx tsx scripts/rehearse-things.ts <store.sqlite | dump.json> [--out <copy.sqlite>]
//
// The input is read, never written: the store is loaded into memory and the step runs there. `--out`
// saves the migrated copy, to look at it. The input is a SQLite file of an Org Durable Object (a local
// one is under .wrangler/state/v3/do/), or a dump: `{ "schema": ["CREATE TABLE ...", ...],
// "tables": { "<name>": [ { "<column>": value, ... }, ... ] } }`, the statements of `sqlite_master` in
// `rowid` order and every row of every table.
//
// A copy of a real store holds people's words (titles, summaries, needs, Docs): keep it out of the
// repository and off shared disks, and delete it after. The output names ids and counts only.

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Sql } from "../src/durable/sql.js";
import { rehearse, report } from "../test/things-rehearsal.js";

const [input, ...flags] = process.argv.slice(2);
if (!input) {
  console.error("usage: npx tsx scripts/rehearse-things.ts <store.sqlite | dump.json> [--out <copy.sqlite>]");
  process.exit(2);
}
const out = flags[0] === "--out" ? flags[1] : undefined;

const db = new DatabaseSync(":memory:");
const bind = (v: unknown) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v) as never;
let depth = 0;
const sql: Sql = {
  exec: <T>(query: string, ...params: unknown[]) => db.prepare(query).all(...params.map(bind)) as T[],
  transaction: (fn) => {
    // Nested, as a Durable Object's `transactionSync` may be: a savepoint each.
    const name = `t${(depth += 1)}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const value = fn();
      db.exec(`RELEASE ${name}`);
      return value;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      depth -= 1;
    }
  },
  arm: () => {},
};

const own = (name: string) => !name.startsWith("sqlite_") && !name.startsWith("_cf_");
if (readFileSync(input).subarray(0, 15).toString() === "SQLite format 3") {
  db.exec(`ATTACH DATABASE 'file:${input.replaceAll("'", "''")}?mode=ro' AS src`);
  const master = db.prepare("SELECT type, name, tbl_name, sql FROM src.sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all() as { type: string; name: string; tbl_name: string; sql: string }[];
  for (const m of master.filter((m) => m.type === "table" && own(m.name))) {
    db.exec(m.sql);
    db.exec(`INSERT INTO main."${m.name}" SELECT * FROM src."${m.name}"`);
  }
  for (const m of master.filter((m) => m.type !== "table" && own(m.tbl_name))) db.exec(m.sql);
  db.exec("DETACH DATABASE src");
} else {
  const dump = JSON.parse(readFileSync(input, "utf8")) as { schema: string[]; tables: Record<string, Record<string, unknown>[]> };
  for (const statement of dump.schema) db.exec(statement);
  for (const [table, rows] of Object.entries(dump.tables)) {
    for (const row of rows) {
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO "${table}" (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => bind(row[k])));
    }
  }
}

const checks = rehearse(sql);
console.log(report(checks));
if (out) {
  db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
  console.log(`the migrated copy is at ${out}`);
}
process.exit(checks.every((c) => c.pass) ? 0 : 1);
