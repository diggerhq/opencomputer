import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { FEED_CODECS, FEED_KINDS, STEPS, type ColumnCodec, type FeedTable } from "../src/actors/org/schema.js";
import { feedRow } from "../src/actors/org/feed-rows.js";
import type { Raw } from "../src/actors/org/records.js";

/** What is declared beside `FEED_TABLES` (work 171, 3.1): each table's column codecs. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`feed-tables-${seq}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, STEPS);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const columnsOf = (sql: Sql, table: string): string[] => sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);

describe("the feed tables' column codecs", () => {
  // The name sets `feedRow` read before the codecs: a time or a boolean by its name in any table, JSON by table.
  const TIMES = ["done_at", "brought_back_at", "earlier_at", "stand_at", "state_at", "at", "created_at"];
  const BOOLS = ["keep", "blocked"];
  const JSONS: Partial<Record<FeedTable, string[]>> = { track: ["former_names"], result: ["meta", "pull"], proposal: ["args"], doc: ["spans"], pref: ["value"], op: ["args", "inverse", "fields"] };

  it("declare, for every table, the columns the name sets coded, and only columns it has", async () => {
    await withOrg((sql) => {
      for (const table of FEED_KINDS.filter((t) => t !== "session")) {
        const columns = columnsOf(sql, table);
        const was: Record<string, ColumnCodec> = {};
        for (const column of columns) {
          if (TIMES.includes(column)) was[column] = "time";
          else if (BOOLS.includes(column)) was[column] = "bool";
          else if (JSONS[table]?.includes(column)) was[column] = "json";
        }
        expect(FEED_CODECS[table], table).toEqual(was);
        for (const column of Object.keys(FEED_CODECS[table])) expect(columns, `${table}.${column}`).toContain(column);
      }
      // `sessionRow` makes the session's row.
      expect(FEED_CODECS.session).toEqual({});
    });
  });

  it("send a time as an ISO string, a boolean as one, JSON parsed, and the rest as stored", () => {
    const place = feedRow("place", { session_id: "cs_1", track_id: null, position: 3, keep: 1, done_at: 1_700_000_000_000, earlier_at: null, version: 7, audience: "org" } as Raw);
    expect(place).toEqual({ kind: "place", id: "cs_1", version: 7, audience: "org", sessionId: "cs_1", trackId: null, position: 3, keep: true, doneAt: "2023-11-14T22:13:20.000Z", earlierAt: null });
    const result = feedRow("result", { id: "res_1", kind: "pr", state_at: 0, meta: '{"a":1}', pull: null, version: 8, audience: "org" } as Raw);
    expect(result).toEqual({ kind: "result", id: "res_1", version: 8, audience: "org", type: "pr", stateAt: "1970-01-01T00:00:00.000Z", meta: { a: 1 }, pull: null });
    // A column of another table's codec name is not coded: `at_seq` is a number, and `proposal` has no time.
    const proposal = feedRow("proposal", { id: "prp_1", kind: "done", args: "[1]", at_seq: 4, version: 9, audience: "org" } as Raw);
    expect(proposal).toEqual({ kind: "proposal", id: "prp_1", version: 9, audience: "org", type: "done", args: [1], atSeq: 4 });
  });
});
