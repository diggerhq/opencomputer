import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { Principal } from "../src/auth/principal.js";
import { FEED_CODECS, FEED_KINDS, FEED_TIES, STEPS, feedKey, type ColumnCodec, type FeedTable } from "../src/actors/org/schema.js";
import { feedRow } from "../src/actors/org/feed-rows.js";
import type { Raw } from "../src/actors/org/records.js";
import { LIVE_PROTOCOL } from "../src/actors/live/contract.js";
import { chunked, feed, mutate, publishFrame } from "../src/actors/org/feed.js";
import { CHUNK_ROWS } from "../src/actors/org/limits.js";
import { patchSession } from "../src/actors/org/sessions.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { linkPerson } from "../src/actors/org/work.js";

/** What is declared beside `FEED_TABLES` (work 171, 3.1): each table's column codecs, and what ties its rows to a session or an owner; and the versions of a write of many rows. */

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
  // With the tables of areas and work (025 section 8.5): their times and booleans by name too, their JSON by table.
  const TIMES = ["done_at", "brought_back_at", "earlier_at", "stand_at", "state_at", "at", "created_at", "archived_at", "hear_next_at", "wait_at", "finished_at", "ended_at", "lapsed_at", "opened_at", "closed_at", "prev_at"];
  const BOOLS = ["keep", "blocked", "is_default"];
  const JSONS: Partial<Record<FeedTable, string[]>> = {
    track: ["former_names"],
    result: ["meta", "pull"],
    proposal: ["args"],
    doc: ["spans"],
    pref: ["value"],
    op: ["args", "inverse", "fields"],
    work: ["wait"],
    ask: ["options", "answer"],
    notes: ["spans"],
  };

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
      expect(tied("session")).toEqual({ session: "id", place: "session_id", result: "session_id", op: "session_id", proposal: "target", work: "session_id", ask: "session_id" });
      expect(tied("owner")).toEqual({ session: "owner", track: "owner", area: "owner" });
      for (const table of FEED_KINDS) for (const column of Object.values(FEED_TIES[table])) expect(columnsOf(sql, table), `${table}.${column}`).toContain(column);
      expect(FEED_KINDS.map(feedKey)).toEqual(["id", "session_id", "id", "id", "id", "track_id", "session_id", "key", "id", "id", "id", "id", "id", "subject", "area_id"]);
    });
  });

  it("move a session's tied rows with its access, and no other row", async () => {
    await withOrg((sql) => {
      const id = "cs_0000000000000001";
      seedAll(sql, id, "usr_a", "org");
      seedAll(sql, "cs_0000000000000002", "usr_a", "org");
      expect(patchSession(sql, Date.now(), A, id, { access: { mode: "owner" } })).toMatchObject({ ok: true });
      const mine = "member:usr_a";
      expect(audiences(sql)).toEqual({ session: [mine, "org"], place: [mine, "org"], track: ["org", "org"], result: [mine, "org"], proposal: [mine, "org"], doc: ["org", "org"], read: [mine, mine], pref: [], machine: [], op: [mine, "org"], area: [], work: [], ask: [], seen: [], notes: [] });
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

  it("move a work and its asks with their session's access, and leave an area's rows its owner's", async () => {
    await withOrg((sql) => {
      const id = "cs_0000000000000001";
      const mine = "member:usr_a";
      seedAll(sql, id, "usr_a", "org");
      transact(sql, Date.now(), (tx) => {
        const v = tx.version();
        sql.exec("INSERT INTO area (id, owner, name, is_default, created_at, version, audience) VALUES ('ar_1', 'usr_a', 'General', 1, 1, ?, ?)", v, mine);
        sql.exec("INSERT INTO work (id, area_id, session_id, position, created_at, created_by, version, audience) VALUES ('wk_0000000000000001', 'ar_1', ?, 1, 1, 'user:usr_a', ?, 'org')", id, v);
        sql.exec("INSERT INTO ask (id, work_id, session_id, for_member, by, source, kind, line, why, state, opened_at, version, audience) VALUES ('ask_1', 'wk_0000000000000001', ?, 'usr_a', 'agent:x', 'agent', 'provide', 'l', 'w', 'open', 1, ?, 'org')", id, v);
        sql.exec("INSERT INTO seen (member, subject, at, version, audience) VALUES ('usr_a', 'wk_0000000000000001', 1, ?, ?)", v, mine);
        sql.exec("INSERT INTO notes (area_id, rev, text, spans, version, audience) VALUES ('ar_1', 1, '', '[]', ?, ?)", v, mine);
      });
      expect(patchSession(sql, Date.now(), A, id, { access: { mode: "owner" } })).toMatchObject({ ok: true });
      expect(audiences(sql)).toMatchObject({ area: [mine], work: [mine], ask: [mine], seen: [mine], notes: [mine] });
      expect(gone(sql).filter((g) => ["area", "work", "ask", "seen", "notes"].includes(g.kind))).toEqual([
        { kind: "ask", id: "ask_1", audience: "org" },
        { kind: "work", id: "wk_0000000000000001", audience: "org" },
      ]);
      const version = sql.exec<{ version: number }>("SELECT version FROM meta")[0]!.version;
      for (const table of ["work", "ask"]) expect(sql.exec(`SELECT version FROM ${table}`), table).toEqual([{ version }]);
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
      expect(audiences(sql)).toEqual({ session: [mine, "org"], place: [mine, "org"], track: [mine, "org"], result: [mine, "org"], proposal: [mine, "org"], doc: [mine, "org"], read: [mine, "member:usr_b"], pref: [], machine: [], op: [mine, "org"], area: [], work: [], ask: [], seen: [], notes: [] });
      expect(gone(sql).filter((g) => g.audience !== `member:${from}`)).toEqual([]);
      expect(gone(sql).map((g) => `${g.kind} ${g.id}`)).toEqual([`doc trk_${id}`, `op op_${id}`, `place ${id}`, `proposal prp_${id}`, `read ${id}`, `result res_${id}`, `session ${id}`, `track trk_${id}`]);
      expect(sql.exec("SELECT owner, writers FROM session ORDER BY id")).toEqual([
        { owner: "usr_a", writers: '["user:usr_a","user:usr_b"]' },
        { owner: "usr_b", writers: '"members"' },
      ]);
      expect(sql.exec("SELECT owner FROM track ORDER BY id")).toEqual([{ owner: "usr_a" }, { owner: "usr_b" }]);
      expect(sql.exec("SELECT audience FROM occurrence ORDER BY session_id")).toEqual([{ audience: mine }, { audience: "org" }]);
      const version = sql.exec<{ version: number }>("SELECT version FROM meta")[0]!.version;
      // Every table `seedAll` writes a row of (it writes none of areas and work: `linkAreas` has its own tests).
      const seeded = FEED_KINDS.filter((t) => !["pref", "machine", "area", "work", "ask", "seen", "notes"].includes(t));
      expect(seeded).toEqual(["session", "place", "track", "result", "proposal", "doc", "read", "op"]);
      for (const table of seeded) expect(sql.exec(`SELECT version FROM ${table} WHERE audience = ?`, mine), table).toEqual([{ version }]);
      expect(sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'Live.publish'").map((r) => JSON.parse(r.body))).toEqual([{ from: version - 1, to: version }]);
    });
  });
});

const head = (sql: Sql): number => sql.exec<{ version: number }>("SELECT version FROM meta")[0]!.version;
const publishOwed = (sql: Sql) => sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'Live.publish'").map((r) => JSON.parse(r.body) as { from: number; to: number });

describe("a write of many rows", () => {
  it("takes a new version every chunk, and owes one publish of the head", async () => {
    await withOrg((sql) => {
      const before = head(sql);
      const versions = transact(sql, Date.now(), (tx) => {
        const version = chunked(tx, 2);
        const out: number[] = [];
        for (let i = 0; i < 5; i += 1) out.push(version(), tx.version());
        return out;
      });
      // Each row's version, and `tx.version()` beside it (a `gone` row's): the same.
      expect(versions).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3].map((n) => before + n));
      expect(head(sql)).toBe(before + 3);
      expect(publishOwed(sql)).toEqual([{ from: before, to: before + 3 }]);
      // More than one version is not sent as one: the head alone, and the client reads.
      expect(publishFrame(sql, publishOwed(sql)[0]!, true)).toEqual({ head: expect.any(String) });
    });
  });

  it("is one version when it is no more than a chunk, as any write is", async () => {
    await withOrg((sql) => {
      const before = head(sql);
      transact(sql, Date.now(), (tx) => {
        const version = chunked(tx);
        for (let i = 0; i < CHUNK_ROWS; i += 1) version();
      });
      expect(head(sql)).toBe(before + 1);
      expect(publishOwed(sql)).toEqual([{ from: before, to: before + 1 }]);
      expect(publishFrame(sql, publishOwed(sql)[0]!, true)).toMatchObject({ version: before + 1, rows: [], gone: [] });
      // Nothing stamped: no version.
      transact(sql, Date.now(), (tx) => void chunked(tx));
      expect(head(sql)).toBe(before + 1);
    });
  });

  it("linkPerson moves a person's many rows in versions of a chunk at most, which the feed reads whole", async () => {
    await withOrg((sql) => {
      const from = "slack:T1:U1";
      const id = "cs_0000000000000001";
      seedAll(sql, id, from, `member:${from}`);
      const prefs = 2 * CHUNK_ROWS + 100;
      transact(sql, Date.now(), (tx) => {
        for (let i = 0; i < prefs; i += 1) sql.exec("INSERT INTO pref (member, key, value, version, audience) VALUES (?, ?, '1', ?, ?)", from, `k${String(i).padStart(5, "0")}`, tx.version(), `member:${from}`);
      });
      sql.exec("DELETE FROM _owed");
      const before = head(sql);
      const cursorBefore = (feed(sql, Date.now(), A, {}) as { to: string }).to;

      linkPerson(sql, Date.now(), from, "usr_a");

      // 8 rows of the session and its track and the prefs change audience, then the session and the track change owner.
      const stamps = 8 + prefs + 2;
      const versions = Math.ceil(stamps / CHUNK_ROWS);
      expect(head(sql)).toBe(before + versions);
      const counts = new Map<number, number>();
      for (const table of FEED_KINDS) for (const row of sql.exec<{ version: number; c: number }>(`SELECT version, COUNT(*) AS c FROM ${table} WHERE audience = 'member:usr_a' GROUP BY version`)) counts.set(row.version, (counts.get(row.version) ?? 0) + row.c);
      expect([...counts.keys()].sort((x, y) => x - y)).toEqual(Array.from({ length: versions }, (_, i) => before + 1 + i));
      for (const [version, count] of counts) expect(count, `version ${version}`).toBeLessThanOrEqual(CHUNK_ROWS);
      expect([...counts.values()].reduce((sum, c) => sum + c, 0)).toBe(8 + prefs);
      // A moved row's `gone` for the old audience has the version the row was moved at.
      expect(sql.exec("SELECT COUNT(*) AS c FROM gone g JOIN pref p ON p.key = g.id WHERE g.kind = 'pref' AND g.version = p.version")).toEqual([{ c: prefs }]);
      expect(sql.exec("SELECT COUNT(*) AS c FROM gone WHERE audience = ?", `member:${from}`)).toEqual([{ c: 8 + prefs }]);
      expect(publishOwed(sql)).toEqual([{ from: before, to: before + versions }]);

      // The member reads them all from where they were.
      const frame = feed(sql, Date.now(), A, { after: cursorBefore }) as { rows: { kind: string }[]; more: boolean };
      expect(frame.more).toBe(false);
      expect(frame.rows.filter((r) => r.kind === "pref")).toHaveLength(prefs);
      expect(sql.exec("SELECT owner FROM session UNION ALL SELECT owner FROM track")).toEqual([{ owner: "usr_a" }, { owner: "usr_a" }]);
    });
  });
});

describe("the protocol number", () => {
  it("is Live's, in a feed frame and in a mutation's reply", async () => {
    await withOrg((sql) => {
      expect(LIVE_PROTOCOL).toBe(1);
      seedAll(sql, "cs_0000000000000001", "usr_a", "org");
      expect(feed(sql, Date.now(), A, {})).toMatchObject({ protocol: LIVE_PROTOCOL });
      expect(mutate(sql, Date.now(), A, { name: "thread.keep", args: { sid: "cs_0000000000000001", keep: true } }, "h")).toMatchObject({ protocol: LIVE_PROTOCOL, version: head(sql) });
    });
  });
});
