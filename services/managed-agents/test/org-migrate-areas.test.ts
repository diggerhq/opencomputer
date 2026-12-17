import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { alarms } from "../src/durable/alarms.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { areasCarry, carryCheck, CARRY_BATCH, failedAskId } from "../src/actors/org/areas-carry.js";
import { areaIdOf, attentionAskId, proposalAskId, workIdOf } from "../src/actors/org/areas-copy.js";
import { CHUNK_ROWS, FEED_ROWS_MAX } from "../src/actors/org/limits.js";
import { feed } from "../src/actors/org/feed.js";
import { normaliseFolded, STEPS } from "../src/actors/org/schema.js";
import { linkPerson } from "../src/actors/org/work.js";
import { AREAS_CARRY, areasStep, hasAreas } from "../src/actors/org/schema-step6.js";
import { A, B, HELPERS_24, HELPERS_33, S, seedAreas } from "./fixtures/areas-seed.js";
import { FIVE_STEPS } from "./fixtures/pre-areas-steps.js";
import { ORG_STEPS } from "./fixtures/pre-collapse-steps.js";
import { member } from "./org.test.js";

/**
 * Step 6 (work 171, section 4.2): a store in the shape of before it, holding a row for each rule
 * of the mapping (fixtures/areas-seed.ts), migrated; what each rule says is asserted on what came out.
 */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-01T00:00:00Z");

type Row = Record<string, unknown>;

/** A store no step has run on. */
function store<T>(name: string, fn: (sql: Sql) => T): Promise<T> {
  return runInDurableObject(ORGS.getByName(name), (_instance, state) => fn(sqlOf(state.storage)));
}
/** The seeded store, as the five steps made it. */
function seeded(sql: Sql, now = NOW): void {
  migrate(sql, [...FIVE_STEPS]);
  seedAreas(sql, now);
}
/** Step 6 at a fixed instant, in a transaction as `migrate` runs it. */
const step = (sql: Sql, now = NOW): void => sql.transaction(() => areasStep(sql, now));

const one = (sql: Sql, query: string, ...params: unknown[]): Row => {
  const rows = sql.exec<Row>(query, ...params);
  expect(rows.length, query + " " + JSON.stringify(params)).toBe(1);
  return rows[0]!;
};
const area = (sql: Sql, id: string) => one(sql, "SELECT * FROM area WHERE id = ?", id);
const work = (sql: Sql, sessionId: string) => one(sql, "SELECT * FROM work WHERE session_id = ?", sessionId);
const ask = (sql: Sql, id: string) => {
  const row = one(sql, "SELECT * FROM ask WHERE id = ?", id);
  return { ...row, options: JSON.parse(row.options as string) as Row[] };
};
const session = (sql: Sql, id: string) => one(sql, "SELECT work_id, parent_session, closed_at FROM session WHERE id = ?", id);
const count = (sql: Sql, query: string, ...params: unknown[]): number => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${query}`, ...params)[0]!.n;
const defaultOf = (sql: Sql, owner: string): string => one(sql, "SELECT id FROM area WHERE owner = ? AND is_default = 1", owner).id as string;

/** Every row of the named tables. */
const dump = (sql: Sql, tables: string[]) => Object.fromEntries(tables.map((t) => [t, sql.exec(`SELECT * FROM ${JSON.stringify(t)} ORDER BY 1, 2`)]));
const allTables = (sql: Sql): string[] =>
  sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").map((t) => t.name);
/** What the build before step 6 reads: the old tables whole, and the old columns of the tables that gained some. */
const OLD = ["place", "track", "proposal", "doc", "doc_rev", "read", "machine"];
const old = (sql: Sql) => ({
  ...dump(sql, OLD),
  session: sql.exec("SELECT id, owner, origin, machine, role, created_at, created_by, title, title_by, blocked, summary, last_active_at, version, audience FROM session ORDER BY id"),
  op: sql.exec("SELECT id, at, by, name, args, inverse, fields, session_id, track_id, at_seq, version, audience FROM op ORDER BY id"),
  result: sql.exec("SELECT id, session_id, kind, ref, title, state, state_at, meta, version, audience FROM result ORDER BY id"),
  occurrence: sql.exec("SELECT n, key, kind, session_id, track_id, by, at, audience FROM occurrence ORDER BY n"),
  pref: sql.exec("SELECT * FROM pref WHERE key <> 'areaOrder' ORDER BY member, key"),
});

describe("step 6: the tables of areas and work, and the copy into them (work 171, section 4.2)", () => {
  it("adds and copies, and changes nothing the build before it reads (section 4.7)", () =>
    store("areas-untouched", (sql) => {
      seeded(sql);
      const before = old(sql);
      const version = one(sql, "SELECT version FROM meta WHERE k = 1").version as number;
      expect(hasAreas(sql)).toBe(false);
      step(sql);
      expect(hasAreas(sql)).toBe(true);
      expect(old(sql)).toEqual(before);
      // Section 4.4: everything it made is in one version (fewer than CHUNK_ROWS rows), and the floor is raised to it.
      expect(one(sql, "SELECT version, floor, areas_at, areas_carried FROM meta WHERE k = 1")).toEqual({ version: version + 1, floor: version + 1, areas_at: NOW, areas_carried: 0 });
      for (const table of ["area", "work", "ask", "seen", "notes"]) expect(count(sql, `${table} WHERE version <> ?`, version + 1), table).toBe(0);
      // Section 4.3: the alarm that does the rest is armed.
      expect(one(sql, "SELECT purpose FROM _alarm WHERE purpose = ?", AREAS_CARRY)).toEqual({ purpose: AREAS_CARRY });
    }));

  it("the tables and columns are 025's as the rulings of 2026-12-17 left them", () =>
    store("areas-shape", (sql) => {
      migrate(sql, [...FIVE_STEPS]);
      step(sql);
      const columns = (table: string) => sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);
      expect(columns("area")).toEqual(["id", "owner", "name", "name_by", "held_to", "held_by", "instructions", "session_id", "is_default", "archived_at", "created_at", "version", "audience"]);
      expect(columns("work")).toEqual([
        "id", "area_id", "placed_by", "session_id", "title", "title_by", "aim", "stands", "next", "hear_next_at", "wait_at", "wait", "state_at",
        "finished_at", "finish_line", "finish_result", "ended_at", "ended_as", "keep", "lapsed_at", "position", "created_at", "created_by", "version", "audience",
      ]);
      expect(columns("ask")).toEqual([
        "id", "work_id", "area_id", "session_id", "for_member", "by", "source", "kind", "cause", "cause_key", "line", "why", "options", "accepts", "recommend",
        "state", "answer", "answered_by", "void_reason", "opened_at", "closed_at", "version", "audience",
      ]);
      expect(columns("seen")).toEqual(["member", "subject", "at", "prev_at", "version", "audience"]);
      expect(columns("notes")).toEqual(["area_id", "rev", "text", "spans", "version", "audience"]);
      expect(columns("notes_rev")).toEqual(["area_id", "rev", "by", "at", "text"]);
      expect(columns("session").slice(-3)).toEqual(["work_id", "parent_session", "closed_at"]);
      expect(columns("result").slice(-1)).toEqual(["created_at"]);
      expect(columns("op").slice(-6)).toEqual(["work_id", "area_id", "cause_session", "cause_turn", "cause_ask", "why"]);
      expect(columns("occurrence").slice(-3)).toEqual(["work_id", "area_id", "ask_id"]);
      const indexes = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").map((i) => i.name);
      for (const index of [
        "area_default", "area_owner", "area_feed", "work_area", "work_hear", "work_wait", "work_feed", "ask_work", "ask_area", "ask_session", "ask_for", "ask_feed",
        "seen_feed", "notes_feed", "session_work", "session_parent", "op_work", "op_cause", "op_cause_ask", "occurrence_work", "occurrence_session",
      ])
        expect(indexes, index).toContain(index);
      expect(indexes).not.toContain("ask_due");
      expect(indexes).not.toContain("op_unasked");
      // An ask is about work or about an area, never both and never neither; its kinds and states are the ones left.
      const insert = (id: string, work: string | null, areaId: string | null, kind: string, state: string) =>
        sql.exec("INSERT INTO ask (id, work_id, area_id, session_id, for_member, by, source, kind, line, why, state, opened_at, version, audience) VALUES (?, ?, ?, 'cs_x', 'usr_a', 'platform', 'agent', ?, 'l', 'w', ?, 0, 0, 'org')", id, work, areaId, kind, state);
      insert("ask_ok", "wk_x", null, "choose", "open");
      expect(() => insert("ask_both", "wk_x", "ar_x", "choose", "open")).toThrow();
      expect(() => insert("ask_neither", null, null, "choose", "open")).toThrow();
      for (const kind of ["approve", "look"]) expect(() => insert(`ask_${kind}`, "wk_x", null, kind, "open"), kind).toThrow();
      expect(() => insert("ask_defaulted", "wk_x", null, "provide", "defaulted")).toThrow();
    }));

  it("run on its own output it writes nothing", () =>
    store("areas-again", (sql) => {
      seeded(sql);
      step(sql);
      const first = dump(sql, allTables(sql));
      step(sql, NOW + 5_000);
      expect(dump(sql, allTables(sql))).toEqual(first);
      // And after the carry.
      expect(areasCarry(sql, NOW + 6_000)).toBe(true);
      const carried = dump(sql, allTables(sql));
      step(sql, NOW + 7_000);
      expect(areasCarry(sql, NOW + 8_000)).toBe(true);
      expect(dump(sql, allTables(sql))).toEqual(carried);
    }));

  it("a store that holds nothing gets the tables and no row", () =>
    store("areas-empty", (sql) => {
      migrate(sql, [...FIVE_STEPS]);
      const meta = one(sql, "SELECT version, floor FROM meta WHERE k = 1");
      step(sql);
      for (const table of ["area", "work", "ask", "seen", "notes", "notes_rev"]) expect(count(sql, table), table).toBe(0);
      expect(one(sql, "SELECT version, floor, areas_at FROM meta WHERE k = 1")).toEqual({ ...meta, areas_at: null });
      expect(areasCarry(sql, NOW)).toBe(true);
      expect(carryCheck(sql)).toMatchObject({ ok: true, before: [], after: [] });
    }));

  it("rules 1 to 4, 35: tracks become areas, with their notes", () =>
    store("areas-tracks", (sql) => {
      seeded(sql);
      step(sql);
      // Rule 1.
      expect(area(sql, "ar_open")).toMatchObject({
        owner: A,
        name: "Launch",
        name_by: `user:${A}`,
        held_to: "Hold the release until the audit is in.",
        held_by: "agent:cs_agopen",
        instructions: "",
        session_id: "cs_agopen",
        is_default: 0,
        archived_at: null,
        created_at: NOW - 20 * DAY,
        audience: `member:${A}`,
      });
      // The agent session is the area's: no work, no parent.
      expect(session(sql, "cs_agopen")).toEqual({ work_id: null, parent_session: null, closed_at: null });
      expect(count(sql, "work WHERE session_id = 'cs_agopen'")).toBe(0);
      // A track whose agent session is not there: an area with no session; a name it lacked is given.
      expect(area(sql, "ar_noagent")).toMatchObject({ name: "Untitled", session_id: null, held_to: null, held_by: null, created_at: NOW });
      // The person's order of tracks.
      expect(JSON.parse(one(sql, "SELECT value FROM pref WHERE member = ? AND key = 'areaOrder'", A).value as string)).toEqual(["ar_done", "ar_open", "ar_doneopen", "ar_noagent"]);
      expect(JSON.parse(one(sql, "SELECT value FROM pref WHERE member = ? AND key = 'areaOrder'", B).value as string)).toEqual(["ar_b"]);
      // Rule 2: done with nothing open is archived, at the instant it was done. Rule 4: its done thread is ended work in it.
      expect(area(sql, "ar_done")).toMatchObject({ archived_at: NOW - 9 * DAY });
      expect(work(sql, "cs_r04")).toMatchObject({ area_id: "ar_done", ended_at: NOW - 10 * DAY, ended_as: "done", finish_line: null, lapsed_at: null });
      // Rule 3: done with an open thread is not archived.
      expect(area(sql, "ar_doneopen")).toMatchObject({ archived_at: null });
      expect(work(sql, "cs_r07")).toMatchObject({ area_id: "ar_doneopen", ended_at: null });
      // No open work is in an archived area.
      expect(count(sql, "work w JOIN area a ON a.id = w.area_id WHERE a.archived_at IS NOT NULL AND w.ended_at IS NULL")).toBe(0);
      // Rule 35.
      expect(one(sql, "SELECT * FROM notes")).toMatchObject({ area_id: "ar_open", rev: 2, text: "Second text", spans: '[{"from":0,"to":6,"by":"user:usr_a"}]', audience: `member:${A}` });
      expect(sql.exec("SELECT area_id, rev, by, at, text FROM notes_rev ORDER BY rev")).toEqual([
        { area_id: "ar_open", rev: 1, by: "user:usr_a", at: NOW - 5 * DAY, text: "First text" },
        { area_id: "ar_open", rev: 2, by: "agent:cs_agopen", at: NOW - 4 * DAY, text: "Second text" },
      ]);
      // Ids map by prefix.
      expect(sql.exec<{ id: string }>("SELECT id FROM area WHERE is_default = 0 ORDER BY id").map((a) => a.id)).toEqual(
        sql.exec<{ id: string }>("SELECT id FROM track ORDER BY id").map((t) => areaIdOf(t.id)).sort(),
      );
    }));

  it("rules 5 to 12, 16: which thread is work and which a helper", () =>
    store("areas-threads", (sql) => {
      seeded(sql);
      step(sql);
      const mine = defaultOf(sql, A);
      // Rule 5.
      expect(work(sql, "cs_r05")).toMatchObject({
        id: "wk_r05",
        area_id: "ar_open",
        placed_by: `user:${A}`,
        title: "Plain",
        title_by: `user:${A}`,
        aim: null,
        stands: null,
        next: null,
        state_at: null,
        finished_at: null,
        ended_at: null,
        lapsed_at: null,
        keep: 0,
        created_at: NOW - 3 * DAY,
        created_by: `user:${A}`,
        audience: "org",
      });
      expect(session(sql, "cs_r05")).toEqual({ work_id: "wk_r05", parent_session: null, closed_at: null });
      expect(work(sql, "cs_r05").position).toBe(one(sql, "SELECT position FROM place WHERE session_id = 'cs_r05'").position);
      // A child of the track's agent is work; the agent placed it, so nobody chose the area.
      expect(work(sql, "cs_r05agent")).toMatchObject({ area_id: "ar_open", placed_by: null });
      expect(session(sql, "cs_r05agent")).toMatchObject({ parent_session: null });
      // No track: the default area (rule 38).
      expect(work(sql, "cs_r05loose")).toMatchObject({ area_id: mine, placed_by: null, keep: 1 });
      // Rule 6: a child is a helper of its parent's work; a helper's child, of the same work.
      expect(session(sql, "cs_r06")).toMatchObject({ work_id: "wk_r05", parent_session: "cs_r05" });
      expect(session(sql, "cs_r06deep")).toMatchObject({ work_id: "wk_r05", parent_session: "cs_r06" });
      // Rule 16: done or not.
      expect(session(sql, "cs_r16")).toMatchObject({ work_id: "wk_r05", parent_session: "cs_r05" });
      for (const id of ["cs_r06", "cs_r06deep", "cs_r16"]) expect(count(sql, "work WHERE session_id = ?", id), id).toBe(0);
      // Rule 7: a person placed it elsewhere, so it is its own work there.
      expect(work(sql, "cs_r07")).toMatchObject({ area_id: "ar_doneopen", placed_by: `user:${A}` });
      expect(session(sql, "cs_r07")).toMatchObject({ work_id: "wk_r07", parent_session: null });
      // Rule 10: a start session with a turn is work in the default area. Rule 8: its child is its helper.
      expect(work(sql, "cs_r10")).toMatchObject({ area_id: mine });
      expect(session(sql, "cs_r08helper")).toMatchObject({ work_id: "wk_r10", parent_session: "cs_r10" });
      // Rule 11: a start session nothing was said to is not copied. Rule 8: its child is its own work.
      expect(session(sql, "cs_r11")).toEqual({ work_id: null, parent_session: null, closed_at: null });
      expect(count(sql, "work WHERE session_id = 'cs_r11'")).toBe(0);
      expect(work(sql, "cs_r08own")).toMatchObject({ area_id: mine });
      expect(session(sql, "cs_r08own")).toMatchObject({ parent_session: null });
      // Rule 9: a parent that is gone.
      expect(work(sql, "cs_r09")).toMatchObject({ area_id: "ar_open", placed_by: null });
      expect(session(sql, "cs_r09")).toMatchObject({ work_id: "wk_r09", parent_session: null });
      // Rule 12: no place. Recent is open; a month quiet is lapsed. Both are placed last in the default area.
      expect(work(sql, "cs_r12new")).toMatchObject({ area_id: mine, lapsed_at: null, ended_at: null });
      expect(work(sql, "cs_r12old")).toMatchObject({ area_id: mine, lapsed_at: NOW, ended_at: null });
      const placedLast = sql.exec<{ position: number }>("SELECT MAX(position) AS position FROM work WHERE area_id = ? AND session_id IN (SELECT session_id FROM place)", mine)[0]!.position;
      expect(work(sql, "cs_r12old").position).toBe(placedLast + 1);
      expect(work(sql, "cs_r12new").position).toBe(placedLast + 2);

      // Every session is exactly one of: an area's, a work's, a helper. The start session of rule 11 is none, until the carry removes it.
      const parts = sql.exec<{ id: string; n: number }>(
        `SELECT s.id, (s.id IN (SELECT session_id FROM area WHERE session_id IS NOT NULL)) + (s.id IN (SELECT session_id FROM work)) + (s.parent_session IS NOT NULL) AS n FROM session s`,
      );
      expect(parts.filter((p) => p.n !== 1).map((p) => p.id)).toEqual(["cs_r11"]);
      // A work's id is its session's; a session of work or a helper names work that exists.
      for (const w of sql.exec<{ id: string; session_id: string }>("SELECT id, session_id FROM work")) expect(w.id).toBe(workIdOf(w.session_id));
      expect(count(sql, "session WHERE work_id IS NOT NULL AND work_id NOT IN (SELECT id FROM work)")).toBe(0);
      expect(count(sql, "session s JOIN work w ON w.session_id = s.id WHERE s.work_id IS NOT w.id")).toBe(0);
      expect(count(sql, "work WHERE area_id NOT IN (SELECT id FROM area)")).toBe(0);
      expect(count(sql, "work")).toBe(26);
      expect(count(sql, "session WHERE parent_session IS NOT NULL")).toBe(8);
    }));

  it("rules 13, 14, 38: another person's area, a Slack-linked owner, the default area", () =>
    store("areas-owners", (sql) => {
      seeded(sql);
      step(sql);
      // Rule 13: A's thread in B's track is work in B's area; its audience stays its session's.
      expect(work(sql, "cs_r13")).toMatchObject({ area_id: "ar_b", placed_by: `user:${B}`, audience: "org" });
      expect(area(sql, "ar_b")).toMatchObject({ owner: B, audience: `member:${B}`, session_id: "cs_agb" });
      // Rule 14: the Slack-linked subject owns its area and its default, as a member does.
      expect(area(sql, "ar_slack")).toMatchObject({ owner: S, audience: `member:${S}` });
      expect(work(sql, "cs_r14")).toMatchObject({ area_id: "ar_slack", audience: `member:${S}` });
      expect(work(sql, "cs_r14loose")).toMatchObject({ area_id: defaultOf(sql, S), audience: `member:${S}` });
      // Rule 38, section 4.3: a default area only for who needed one, one each, and only the row.
      expect(sql.exec<{ owner: string }>("SELECT owner FROM area WHERE is_default = 1 ORDER BY owner").map((a) => a.owner)).toEqual([S, A].sort());
      expect(area(sql, defaultOf(sql, A))).toMatchObject({ name: "General", name_by: null, session_id: null, held_to: null, archived_at: null, created_at: NOW, audience: `member:${A}` });
      expect(defaultOf(sql, A)).toMatch(/^ar_/);
      expect(count(sql, "area")).toBe(8);
    }));

  it("rule 14: linking the Slack subject to a member re-keys its areas, asks and seen rows; one default area is left", () =>
    store("areas-link", (sql) => {
      seeded(sql);
      step(sql);
      const slackDefault = defaultOf(sql, S);
      const mine = defaultOf(sql, A);
      // An ask addressed to the Slack subject, and something both have seen.
      sql.exec("UPDATE ask SET for_member = ?, audience = ? WHERE id = 'ask_r29'", S, `member:${S}`);
      sql.exec("INSERT INTO seen (member, subject, at, version, audience) VALUES (?, 'wk_r05', ?, 1, ?)", S, NOW - 5, `member:${S}`);
      const version = one(sql, "SELECT version FROM meta WHERE k = 1").version as number;
      linkPerson(sql, NOW + 1_000, S, A);
      for (const [table, column] of [["area", "owner"], ["ask", "for_member"], ["seen", "member"]] as const) expect(count(sql, `${table} WHERE ${column} = ?`, S), table).toBe(0);
      for (const table of ["area", "work", "ask", "seen", "notes", "session"]) expect(count(sql, `${table} WHERE audience = ?`, `member:${S}`), table).toBe(0);
      // The member's default stays; the Slack subject's is an ordinary area of the member's.
      expect(defaultOf(sql, A)).toBe(mine);
      expect(area(sql, slackDefault)).toMatchObject({ owner: A, is_default: 0, name: "General", audience: `member:${A}` });
      expect(area(sql, "ar_slack")).toMatchObject({ owner: A, audience: `member:${A}` });
      expect(work(sql, "cs_r14")).toMatchObject({ area_id: "ar_slack", audience: `member:${A}` });
      expect(ask(sql, "ask_r29")).toMatchObject({ for_member: A, audience: `member:${A}` });
      // What both had seen keeps the member's row; what only the Slack subject had seen is the member's now.
      expect(one(sql, "SELECT at FROM seen WHERE member = ? AND subject = 'wk_r05'", A)).toEqual({ at: NOW });
      expect(one(sql, "SELECT member, audience FROM seen WHERE subject = 'ar_slack'")).toEqual({ member: A, audience: `member:${A}` });
      // Every row it moved has a version of its own transaction.
      expect(count(sql, "area WHERE owner = ? AND version <= ?", A, version)).toBe(5);
      expect(count(sql, "area WHERE version > ?", version)).toBe(2);
      // Again: nothing.
      const after = dump(sql, ["area", "work", "ask", "seen", "notes"]);
      linkPerson(sql, NOW + 2_000, S, A);
      expect(dump(sql, ["area", "work", "ask", "seen", "notes"])).toEqual(after);
    }));

  it("rules 15, 17, 18, 22 to 25: done, Earlier, ready", () =>
    store("areas-states", (sql) => {
      seeded(sql);
      step(sql);
      // Rule 15: ended as done, with the outcome's words.
      expect(work(sql, "cs_r15")).toMatchObject({ ended_at: NOW - 6 * DAY, ended_as: "done", finish_line: "Shipped in 4.2", finished_at: null, lapsed_at: null });
      // Rule 17.
      expect(work(sql, "cs_r17")).toMatchObject({ lapsed_at: NOW - 12 * DAY, ended_at: null });
      // Rule 18: brought back is open work, nothing more.
      expect(work(sql, "cs_r18")).toMatchObject({ lapsed_at: null, ended_at: null, finished_at: null });
      // Rule 22: an unseen ready mark is finished work, with its line and its result.
      expect(work(sql, "cs_r22")).toMatchObject({ finished_at: NOW, state_at: NOW, finish_line: "The fix is up", finish_result: "res_r22", stands: null, ended_at: null, lapsed_at: null });
      // Rule 23: with attention, the ask only; what was ready is where it stands.
      expect(work(sql, "cs_r23")).toMatchObject({ finished_at: null, finish_line: null, stands: "Half of it is ready", state_at: NOW });
      expect(ask(sql, attentionAskId("cs_r23"))).toMatchObject({ work_id: "wk_r23", line: "Pick a region", state: "open" });
      // Rule 24: a helper's ready mark makes nothing.
      expect(count(sql, "ask WHERE session_id = 'cs_r24'")).toBe(0);
      expect(count(sql, "work WHERE finished_at IS NOT NULL")).toBe(1);
      // Rule 25: a ready mark that was seen is not finished.
      expect(work(sql, "cs_r25")).toMatchObject({ finished_at: null, state_at: null, stands: null });
      // Rule 34: a result keeps its row and gets the instant it was made.
      expect(one(sql, "SELECT created_at FROM result WHERE id = 'res_r22'")).toEqual({ created_at: NOW - 3 * DAY });
    }));

  it("rules 19 to 21, 26 to 31: what needed the person is an ask", () =>
    store("areas-asks", (sql) => {
      seeded(sql);
      step(sql);
      const common = { source: "agent", state: "open", cause: null, opened_at: NOW, closed_at: null, answer: null };
      // Rule 19: an open harness ask stays in the summary; no row is made for it.
      expect(count(sql, "ask WHERE session_id = 'cs_r19'")).toBe(0);
      // Rule 20.
      expect(ask(sql, "ask_r20_attention")).toMatchObject({
        ...common,
        work_id: "wk_r20",
        area_id: null,
        session_id: "cs_r20",
        for_member: A,
        by: "agent:cs_r20",
        kind: "provide",
        accepts: "text",
        line: "The flaky test is back.",
        why: "Raised before the migration.",
        options: [],
        recommend: null,
        audience: "org",
      });
      // Rule 21: a helper's is on its work, and names the helper.
      expect(ask(sql, "ask_r21_attention")).toMatchObject({ ...common, work_id: "wk_r05", session_id: "cs_r21", by: "agent:cs_r21", kind: "provide", accepts: "text", line: "Helper is stuck" });
      // Rule 13: in another person's area the ask is for that person.
      expect(ask(sql, "ask_r13_attention")).toMatchObject({ work_id: "wk_r13", for_member: B, audience: "org" });
      // Rule 26.
      expect(ask(sql, proposalAskId("prp_r26"))).toMatchObject({
        ...common,
        id: "ask_r26",
        work_id: "wk_r26",
        session_id: "cs_r26",
        by: "agent:cs_agopen",
        kind: "choose",
        accepts: null,
        line: "This one is finished.",
        why: "Proposed before the migration.",
        recommend: "done",
        options: [
          { id: "done", label: "Mark done", apply: { name: "work.end", args: { as: "done" } } },
          { id: "leave", label: "Not yet" },
        ],
      });
      // Rule 27.
      expect(ask(sql, "ask_r27")).toMatchObject({ work_id: "wk_r27", kind: "choose", recommend: "move", line: "This belongs with the rest." });
      expect(ask(sql, "ask_r27").options).toEqual([{ id: "move", label: "Move", apply: { name: "work.move", args: { areaId: "ar_noagent" } } }, { id: "leave", label: "Not yet" }]);
      // Rule 28.
      expect(ask(sql, "ask_r28")).toMatchObject({ work_id: "wk_r28", kind: "choose", recommend: "wrap", by: "agent:cs_r28" });
      expect(ask(sql, "ask_r28").options[0]).toEqual({ id: "wrap", label: "Make the area", apply: { name: "area.create", args: { name: "Spin-off", work: ["wk_r28"] } } });
      // Rule 29: on the area, raised through the area's session.
      expect(ask(sql, "ask_r29")).toMatchObject({ ...common, work_id: null, area_id: "ar_open", session_id: "cs_agopen", for_member: A, by: "agent:cs_r05", kind: "choose", accepts: null, recommend: "save", line: "Tighten the notes.", audience: `member:${A}` });
      expect(ask(sql, "ask_r29").options).toEqual([{ id: "save", label: "Save", apply: { name: "notes.save", args: { baseRev: 2, text: "Third text", spans: [] } } }, { id: "leave", label: "Don't" }]);
      // Rule 30: nothing an answer applies; the person archives it, and answers in words.
      expect(ask(sql, "ask_r30")).toMatchObject({ ...common, area_id: "ar_open", work_id: null, kind: "provide", accepts: "text", options: [], recommend: null, line: "Proposed before the migration: archive this area. Everything here has shipped." });
      // Rule 31: on a helper there is nothing to apply.
      expect(ask(sql, "ask_r31")).toMatchObject({ work_id: "wk_r05", session_id: "cs_r31", by: "agent:cs_r05", kind: "provide", accepts: "text", options: [], recommend: null, line: "The helper is finished." });
      // A `choose` ask has two options and names the first; a `provide` ask has none.
      expect(count(sql, "ask WHERE kind = 'choose' AND (json_array_length(options) <> 2 OR recommend IS NOT json_extract(options, '$[0].id') OR json_extract(options, '$[0].apply.name') IS NULL)")).toBe(0);
      expect(count(sql, "ask WHERE kind = 'provide' AND (options <> '[]' OR accepts IS NOT 'text' OR recommend IS NOT NULL)")).toBe(0);
      // A target that is gone raises nothing, a settled proposal neither; the proposals themselves are left (section 4.7).
      expect(count(sql, "ask")).toBe(10);
      expect(count(sql, "ask WHERE (work_id IS NULL) = (area_id IS NULL)")).toBe(0);
      expect(count(sql, "proposal WHERE state = 'open'")).toBe(7);
    }));

  it("rules 34, 36, 37: ops name their work and area, and what was read is seen", () =>
    store("areas-ops-seen", (sql) => {
      seeded(sql);
      step(sql);
      // Rule 36: `inverse` and `track_id` stay (asserted whole in the first test); the new columns say where.
      expect(sql.exec("SELECT id, work_id, area_id, cause_session, cause_turn, cause_ask, why FROM op ORDER BY id")).toEqual([
        { id: "op_agent", work_id: null, area_id: "ar_open", cause_session: null, cause_turn: null, cause_ask: null, why: null },
        { id: "op_helper", work_id: "wk_r05", area_id: "ar_open", cause_session: null, cause_turn: null, cause_ask: null, why: null },
        { id: "op_nowhere", work_id: null, area_id: null, cause_session: null, cause_turn: null, cause_ask: null, why: null },
        { id: "op_thread", work_id: "wk_r05", area_id: "ar_open", cause_session: null, cause_turn: null, cause_ask: null, why: null },
        { id: "op_track", work_id: null, area_id: "ar_open", cause_session: null, cause_turn: null, cause_ask: null, why: null },
      ]);
      // Rule 37: each area is seen by its owner, so nothing in it is new on the first open.
      for (const a of sql.exec<{ id: string; owner: string }>("SELECT id, owner FROM area")) {
        expect(one(sql, "SELECT at, prev_at, audience FROM seen WHERE member = ? AND subject = ?", a.owner, a.id)).toEqual({ at: NOW, prev_at: null, audience: `member:${a.owner}` });
      }
      // Work is seen by who had read its thread to the end: A had read cs_r05 and cs_r25, B had read cs_r13; cs_r09 and cs_r22 were unread.
      expect(sql.exec("SELECT member, subject FROM seen WHERE subject LIKE 'wk_%' ORDER BY subject")).toEqual([
        { member: A, subject: "wk_r05" },
        { member: B, subject: "wk_r13" },
        { member: A, subject: "wk_r25" },
      ]);
      expect(count(sql, "seen")).toBe(11);
    }));

  it("areasCarry: removes the empty start session, raises the asks of rule 32, and the count check holds (sections 4.3, 4.8)", () =>
    store("areas-carry", (sql) => {
      seeded(sql);
      step(sql);
      // Before the carry the failed turns have no ask yet: the check names them as lost.
      expect(carryCheck(sql).lost).toEqual(["cs_agb", "cs_r32"]);

      const events: { name: string; fields: Record<string, unknown>; level?: string }[] = [];
      const done = areasCarry(sql, NOW + 1_000, ((name: string, fields: Record<string, unknown>, level?: string) => events.push({ name, fields, level })) as never);
      expect(done).toBe(true);
      expect(one(sql, "SELECT areas_carried FROM meta WHERE k = 1")).toEqual({ areas_carried: 1 });

      // Rule 11.
      expect(count(sql, "session WHERE id = 'cs_r11'")).toBe(0);
      expect(count(sql, "place WHERE session_id = 'cs_r11'")).toBe(0);
      expect(count(sql, "session WHERE id = 'cs_r10'")).toBe(1);
      expect(count(sql, "session s WHERE s.id NOT IN (SELECT session_id FROM area WHERE session_id IS NOT NULL) AND s.id NOT IN (SELECT session_id FROM work) AND s.parent_session IS NULL")).toBe(0);

      // Rule 32: the product's ask about the failed turn, on the work.
      expect(ask(sql, failedAskId("cs_r32"))).toMatchObject({
        id: "ask_r32_failed",
        work_id: "wk_r32",
        area_id: null,
        session_id: "cs_r32",
        for_member: A,
        by: "platform",
        source: "product",
        kind: "attention",
        cause: "failed",
        cause_key: "cs_r32:1:18",
        line: '"Bill run" stopped: Out of credits.',
        recommend: "retry",
        state: "open",
        opened_at: NOW + 1_000,
        options: [
          { id: "retry", label: "Retry" },
          { id: "leave", label: "Leave" },
          { id: "drop", label: "Drop" },
        ],
      });
      // On an area's session: on the area, and an area is not dropped.
      expect(ask(sql, "ask_agb_failed")).toMatchObject({ work_id: null, area_id: "ar_b", for_member: B, audience: `member:${B}`, line: '"B\'s" stopped: Out of credits.' });
      expect(ask(sql, "ask_agb_failed").options.map((o) => o.id)).toEqual(["retry", "leave"]);
      // Under Earlier: lapsed work is not asked about. Rule 33: nor is a helper.
      expect(count(sql, "ask WHERE session_id IN ('cs_r32earlier', 'cs_r33')")).toBe(0);
      expect(count(sql, "ask")).toBe(12);

      // Section 4.8: nothing that needed the person is lost, nothing new is claimed; the helpers of rules 24 and 33 are the named difference.
      const check = carryCheck(sql);
      expect(check).toMatchObject({ ok: true, lost: [], extra: [], helpers24: HELPERS_24, helpers33: HELPERS_33 });
      expect(check.before.filter((id) => !check.after.includes(id))).toEqual([...HELPERS_24, ...HELPERS_33].sort());
      expect(check.before).toEqual(["cs_agb", "cs_agopen", "cs_r13", "cs_r19", "cs_r20", "cs_r21", "cs_r22", "cs_r23", "cs_r24", "cs_r26", "cs_r27", "cs_r28", "cs_r31", "cs_r32", "cs_r33"]);
      expect(check.counts).toMatchObject({ tracks: 6, areas: 8, work: 26, asks: 12, finished: 1, proposals: 7, attention: 4 });
      expect(events.map((e) => e.name)).toEqual(["org.areas_carried"]);
      expect(events[0]!.fields).toMatchObject({ ok: true, helpers_ready: 1, helpers_failed: 1 });

      // Again: nothing.
      const after = dump(sql, allTables(sql));
      expect(areasCarry(sql, NOW + 2_000)).toBe(true);
      expect(dump(sql, allTables(sql))).toEqual(after);
    }));

  it("the count check names what a copy lost", () =>
    store("areas-lost", (sql) => {
      seeded(sql);
      step(sql);
      areasCarry(sql, NOW + 1_000);
      sql.exec("DELETE FROM ask WHERE id = 'ask_r20_attention'");
      sql.exec("UPDATE work SET finished_at = ? WHERE id = 'wk_r18'", NOW);
      expect(carryCheck(sql)).toMatchObject({ ok: false, lost: ["cs_r20"], extra: ["cs_r18"] });
    }));

  it("section 4.4: a large store is copied in versions of at most CHUNK_ROWS rows, and an old cursor is answered reset", () =>
    store("areas-large", (sql) => {
      migrate(sql, [...FIVE_STEPS]);
      const N = 1200;
      sql.transaction(() => {
        for (let i = 0; i < N; i += 1) {
          const id = `cs_big${String(i).padStart(5, "0")}`;
          sql.exec(
            `INSERT INTO session (id, owner, origin, machine, role, created_at, created_by, title, title_by, blocked, summary, last_active_at, version, audience)
             VALUES (?, ?, '{"type":"api","client":null,"slack":null}', 'org_t', NULL, ?, ?, NULL, NULL, 0, '{"lastAgentSeq":3,"lastTurn":{"id":"tn_1","status":"completed"},"queued":[],"inbox":[]}', ?, 1, 'org')`,
            id,
            A,
            NOW - DAY,
            `user:${A}`,
            NOW - DAY,
          );
          sql.exec("INSERT INTO place (session_id, track_id, position, placed_by, keep, version, audience) VALUES (?, NULL, ?, ?, 0, 1, 'org')", id, i + 1, `user:${A}`);
        }
        sql.exec("UPDATE meta SET version = 1 WHERE k = 1");
      });
      const cursorBefore = (feed(sql, NOW, member(A), { kinds: ["machine"] }) as unknown as { to: string }).to;
      expect(typeof cursorBefore).toBe("string");

      step(sql);
      expect(count(sql, "work")).toBe(N);
      // One default area and its seen row, and the work: nothing in them was read, so no work is seen.
      const perVersion = sql.exec<{ version: number; n: number }>(
        `SELECT version, COUNT(*) AS n FROM (SELECT version FROM area UNION ALL SELECT version FROM work UNION ALL SELECT version FROM ask UNION ALL SELECT version FROM seen UNION ALL SELECT version FROM notes) GROUP BY version ORDER BY version`,
      );
      expect(perVersion.reduce((sum, v) => sum + v.n, 0)).toBe(N + 2);
      expect(perVersion.map((v) => v.version)).toEqual([2, 3, 4]);
      for (const v of perVersion) expect(v.n).toBeLessThanOrEqual(CHUNK_ROWS);
      // A version is read whole, so a page of the snapshot holds at most a page's rows.
      expect(CHUNK_ROWS).toBeLessThan(FEED_ROWS_MAX);
      expect(one(sql, "SELECT version, floor FROM meta WHERE k = 1")).toEqual({ version: 4, floor: 4 });
      // Every cursor from before is below the floor.
      expect(feed(sql, NOW, member(A), { after: cursorBefore })).toEqual({ reset: true, cursor: null });
      expect(feed(sql, NOW, member(A), {})).toMatchObject({ from: null, to: expect.any(String) });

      // The carry sends access in batches, arming itself until it is through.
      let runs = 0;
      while (!areasCarry(sql, NOW + runs)) {
        runs += 1;
        expect(one(sql, "SELECT areas_carried FROM meta WHERE k = 1")).toEqual({ areas_carried: 0 });
        expect(count(sql, "_alarm WHERE purpose = ?", AREAS_CARRY)).toBe(1);
        expect(runs).toBeLessThanOrEqual(N / CARRY_BATCH + 1);
      }
      expect(runs).toBe(N / CARRY_BATCH);
      expect(one(sql, "SELECT areas_carried, areas_carry_after FROM meta WHERE k = 1")).toEqual({ areas_carried: 1, areas_carry_after: `cs_big${String(N - 1).padStart(5, "0")}` });
      expect(carryCheck(sql)).toMatchObject({ ok: true });
      // Nothing of this store is sent: the test is of the batches, not of 2,400 calls to the fakes.
      sql.exec("DELETE FROM _alarm");
      alarms.clear(sql, AREAS_CARRY);
    }));
});

describe("step 6 by the count of steps applied (work 171, section 4.2)", () => {
  /** What the copy made, without the instants that are the run's own and with a default area named by its owner. */
  function made(sql: Sql) {
    const names = new Map(sql.exec<{ id: string; owner: string }>("SELECT id, owner FROM area WHERE is_default = 1").map((a) => [a.id, `default:${a.owner}`]));
    const named = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? id) : id);
    const set = (at: unknown) => at !== null;
    return {
      areas: sql
        .exec<Row>("SELECT id, owner, name, name_by, held_to, held_by, session_id, is_default, archived_at, audience FROM area")
        .map((a) => ({ ...a, id: named(a.id), archived_at: set(a.archived_at) }))
        .sort((x, y) => String(x.id).localeCompare(String(y.id))),
      work: sql
        .exec<Row>("SELECT id, area_id, placed_by, session_id, title, title_by, stands, finish_line, finish_result, ended_as, keep, position, created_by, audience, state_at, finished_at, ended_at, lapsed_at FROM work ORDER BY id")
        .map((w) => ({ ...w, area_id: named(w.area_id), state_at: set(w.state_at), finished_at: set(w.finished_at), ended_at: set(w.ended_at), lapsed_at: set(w.lapsed_at) })),
      asks: sql
        .exec<Row>("SELECT id, work_id, area_id, session_id, for_member, by, source, kind, cause, cause_key, line, why, options, accepts, recommend, state, audience FROM ask ORDER BY id")
        .map((k) => ({ ...k, area_id: named(k.area_id) })),
      seen: sql
        .exec<Row>("SELECT member, subject FROM seen")
        .map((s) => `${s.member as string} ${named(s.subject) as string}`)
        .sort(),
      notes: sql.exec("SELECT area_id, rev, text, spans, audience FROM notes ORDER BY area_id"),
      revs: sql.exec("SELECT area_id, rev, by, text FROM notes_rev ORDER BY area_id, rev"),
      sessions: sql.exec("SELECT id, work_id, parent_session FROM session ORDER BY id"),
      ops: sql.exec<Row>("SELECT id, work_id, area_id FROM op ORDER BY id"),
      order: sql.exec("SELECT member, value FROM pref WHERE key = 'areaOrder' ORDER BY member"),
      check: (({ before, after, helpers24, helpers33, lost, extra, ok }) => ({ before, after, helpers24, helpers33, lost, extra, ok }))(carryCheck(sql)),
    };
  }
  /** Seed a store the given steps made, then open it as the actor does: `normaliseFolded`, `migrate`; then the alarm. */
  const opened = (name: string, steps: ((sql: Sql) => void)[]) =>
    store(name, (sql) => {
      const now = Date.now();
      migrate(sql, steps);
      seedAreas(sql, now);
      normaliseFolded(sql);
      migrate(sql, STEPS);
      const at = one(sql, "SELECT areas_at FROM meta WHERE k = 1").areas_at as number;
      expect(at).toBeGreaterThanOrEqual(now);
      // Opened again, as on every start: nothing more.
      const first = dump(sql, allTables(sql));
      expect(normaliseFolded(sql)).toBe(false);
      migrate(sql, STEPS);
      expect(dump(sql, allTables(sql))).toEqual(first);
      expect(areasCarry(sql, Date.now())).toBe(true);
      return { applied: one(sql, "SELECT applied FROM _migrations WHERE k = 1").applied, made: made(sql) };
    });

  it("a store at five steps is migrated by its count; one that counted the old steps (6 or 8, from before the fold) is normalised and migrated the same", async () => {
    const five = await opened("areas-count-five", [...FIVE_STEPS]);
    const six = await opened("areas-count-six", ORG_STEPS.slice(0, 6));
    const eight = await opened("areas-count-eight", ORG_STEPS);
    expect(five.applied).toBe(STEPS.length);
    expect(STEPS.length).toBe(6);
    // The rule set their count to five, so the step ran by count for them too.
    expect(six.applied).toBe(6);
    expect(eight.applied).toBe(6);
    expect(five.made.check).toMatchObject({ ok: true, helpers24: HELPERS_24, helpers33: HELPERS_33 });
    expect(five.made.work.length).toBe(26);
    expect(five.made.asks.length).toBe(12);
    expect(six.made).toEqual(five.made);
    expect(eight.made).toEqual(five.made);
  });

  it("a store made new has the tables, and nothing is from before", () =>
    store("areas-new", (sql) => {
      normaliseFolded(sql);
      migrate(sql, STEPS);
      expect(hasAreas(sql)).toBe(true);
      expect(one(sql, "SELECT areas_at, areas_carried FROM meta WHERE k = 1")).toEqual({ areas_at: null, areas_carried: 0 });
      expect(areasCarry(sql, Date.now())).toBe(true);
      expect(one(sql, "SELECT areas_carried FROM meta WHERE k = 1")).toEqual({ areas_carried: 1 });
    }));
});
