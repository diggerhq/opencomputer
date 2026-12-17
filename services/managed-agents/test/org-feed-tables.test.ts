import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { Principal } from "../src/auth/principal.js";
import { FEED_CODECS, FEED_KINDS, FEED_TIES, STEPS, feedKey, type ColumnCodec, type FeedTable } from "../src/actors/org/schema.js";
import { feedRow } from "../src/actors/org/feed-rows.js";
import type { Raw } from "../src/actors/org/records.js";
import { patchSession } from "../src/actors/org/sessions.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { linkPerson } from "../src/actors/org/work.js";

/** What is declared beside `FEED_TABLES` (work 171, 3.1): each table's column codecs, and what ties its rows to a session or an owner. */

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

const A: Principal = {
  org: "org_t",
  admin: false,
  credential: { id: "c", expiresAt: null },
  subject: "usr_a",
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", "member:usr_a"],
};

/** A session with a row of every feed table that names it, all of `audience`; and a track of its owner. */
function seedAll(sql: Sql, id: string, owner: string, audience: string): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({ id, owner, origin: { type: "api", client: null, slack: null }, machine: "org_t", role: null, createdBy: `user:${owner}`, summary: emptySummary({}, "First words"), audience, writers: audience === "org" ? "members" : [`user:${owner}`, "user:usr_b"] });
    tx.addPlace({ sessionId: id, placedBy: `user:${owner}`, audience });
    const v = tx.version();
    sql.exec("INSERT INTO result (id, session_id, kind, ref, version, audience) VALUES (?, ?, 'pr', 'r', ?, ?)", `res_${id}`, id, v, audience);
    sql.exec("INSERT INTO proposal (id, kind, target, by, state, version, audience) VALUES (?, 'done', ?, 'agent:x', 'open', ?, ?)", `prp_${id}`, id, v, audience);
    sql.exec("INSERT INTO op (id, at, by, name, args, fields, session_id, version, audience) VALUES (?, 1, 'user:x', 'thread.keep', '{}', '{}', ?, ?, ?)", `op_${id}`, id, v, audience);
    sql.exec("INSERT INTO read (member, session_id, read_seq, version, audience) VALUES (?, ?, 1, ?, ?)", owner, id, v, `member:${owner}`);
    sql.exec("INSERT INTO track (id, owner, agent_session, position, created_by, version, audience) VALUES (?, ?, ?, 1, ?, ?, ?)", `trk_${id}`, owner, `agent_${id}`, `user:${owner}`, v, audience);
    sql.exec("INSERT INTO doc (track_id, rev, text, spans, version, audience) VALUES (?, 1, '', '[]', ?, ?)", `trk_${id}`, v, audience);
    sql.exec("INSERT INTO occurrence (n, key, kind, session_id, by, at, audience) VALUES ((SELECT COALESCE(MAX(n), 0) + 1 FROM occurrence), ?, 'thread.kept', ?, NULL, 1, ?)", `k_${id}`, id, audience);
  });
}

const audiences = (sql: Sql): Record<string, string[]> =>
  Object.fromEntries(FEED_KINDS.map((table) => [table, sql.exec<{ audience: string }>(`SELECT audience FROM ${table} ORDER BY ${feedKey(table)}`).map((r) => r.audience)]));
const gone = (sql: Sql) => sql.exec<{ kind: string; id: string; audience: string }>("SELECT kind, id, audience FROM gone ORDER BY kind, id");

describe("the feed tables' ties", () => {
  it("name columns the tables have: the moves `setAccess` listed, and the owners `linkPerson` re-keyed", async () => {
    await withOrg((sql) => {
      const tied = (which: "session" | "owner") => Object.fromEntries(FEED_KINDS.filter((t) => FEED_TIES[t][which] !== undefined).map((t) => [t, FEED_TIES[t][which]]));
      expect(tied("session")).toEqual({ session: "id", place: "session_id", result: "session_id", op: "session_id", proposal: "target" });
      expect(tied("owner")).toEqual({ session: "owner", track: "owner" });
      for (const table of FEED_KINDS) for (const column of Object.values(FEED_TIES[table])) expect(columnsOf(sql, table), `${table}.${column}`).toContain(column);
      expect(FEED_KINDS.map(feedKey)).toEqual(["id", "session_id", "id", "id", "id", "track_id", "session_id", "key", "id", "id"]);
    });
  });

  it("move a session's tied rows with its access, and no other row", async () => {
    await withOrg((sql) => {
      const id = "cs_0000000000000001";
      seedAll(sql, id, "usr_a", "org");
      seedAll(sql, "cs_0000000000000002", "usr_a", "org");
      expect(patchSession(sql, Date.now(), A, id, { access: { mode: "owner" } })).toMatchObject({ ok: true });
      const mine = "member:usr_a";
      expect(audiences(sql)).toEqual({ session: [mine, "org"], place: [mine, "org"], track: ["org", "org"], result: [mine, "org"], proposal: [mine, "org"], doc: ["org", "org"], read: [mine, mine], pref: [], machine: [], op: [mine, "org"] });
      expect(gone(sql)).toEqual([
        { kind: "op", id: `op_${id}`, audience: "org" },
        { kind: "place", id, audience: "org" },
        { kind: "proposal", id: `prp_${id}`, audience: "org" },
        { kind: "result", id: `res_${id}`, audience: "org" },
        { kind: "session", id, audience: "org" },
      ]);
      expect(sql.exec("SELECT session_id, audience FROM occurrence ORDER BY session_id")).toEqual([
        { session_id: id, audience: mine },
        { session_id: "cs_0000000000000002", audience: "org" },
      ]);
      // The moved rows share the one version of the change.
      const version = sql.exec<{ version: number }>("SELECT version FROM meta")[0]!.version;
      for (const table of ["session", "place", "result", "proposal", "op"]) expect(sql.exec(`SELECT version FROM ${table} WHERE audience = ?`, mine), table).toEqual([{ version }]);
    });
  });

  it("move every row of a Slack person's audience to the member, and re-key what they own", async () => {
    await withOrg((sql) => {
      const from = "slack:T1:U1";
      const id = "cs_0000000000000001";
      seedAll(sql, id, from, `member:${from}`);
      seedAll(sql, "cs_0000000000000002", "usr_b", "org");
      linkPerson(sql, Date.now(), from, "usr_a");
      const mine = "member:usr_a";
      expect(audiences(sql)).toEqual({ session: [mine, "org"], place: [mine, "org"], track: [mine, "org"], result: [mine, "org"], proposal: [mine, "org"], doc: [mine, "org"], read: [mine, "member:usr_b"], pref: [], machine: [], op: [mine, "org"] });
      expect(gone(sql).filter((g) => g.audience !== `member:${from}`)).toEqual([]);
      expect(gone(sql).map((g) => `${g.kind} ${g.id}`)).toEqual([`doc trk_${id}`, `op op_${id}`, `place ${id}`, `proposal prp_${id}`, `read ${id}`, `result res_${id}`, `session ${id}`, `track trk_${id}`]);
      expect(sql.exec("SELECT owner, writers FROM session ORDER BY id")).toEqual([
        { owner: "usr_a", writers: '["user:usr_a","user:usr_b"]' },
        { owner: "usr_b", writers: '"members"' },
      ]);
      expect(sql.exec("SELECT owner FROM track ORDER BY id")).toEqual([{ owner: "usr_a" }, { owner: "usr_b" }]);
      expect(sql.exec("SELECT audience FROM occurrence ORDER BY session_id")).toEqual([{ audience: mine }, { audience: "org" }]);
      const version = sql.exec<{ version: number }>("SELECT version FROM meta")[0]!.version;
      for (const table of FEED_KINDS.filter((t) => t !== "pref" && t !== "machine")) expect(sql.exec(`SELECT version FROM ${table} WHERE audience = ?`, mine), table).toEqual([{ version }]);
      expect(sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'Live.publish'").map((r) => JSON.parse(r.body))).toEqual([{ from: version - 1, to: version }]);
    });
  });
});
