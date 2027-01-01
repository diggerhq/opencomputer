import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { cursor } from "../src/durable/cursor.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { OrgDurableObject, OrgOut } from "../src/actors/org/durable-object.js";
import { addAnchors, addNeeds, addThings, completeFolded, STEPS } from "../src/actors/org/schema.js";
import { isId } from "../src/ids/session-ids.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { doc, docRevisions } from "../src/actors/org/work.js";
import { rehearse, report } from "./things-rehearsal.js";

/**
 * The step that makes tracks threads with parents (work 174 5.1), and its checks (5.2), on a store
 * written as the build before wrote it: one fixture with every rule, 1 to 23.
 */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
/** The steps of the build before (main, with the additive server): through the anchors, without needs and without parents. */
const BEFORE = STEPS.slice(0, STEPS.indexOf(addAnchors) + 1);

type Calls = unknown[][];

/** Run `fn` on a new Org, every call out replaced by a recorder. Its storage is empty until `fn` fills it. */
async function withActor<T>(name: string, fn: (org: OrgDurableObject, sql: Sql, calls: Calls) => Promise<T>): Promise<T> {
  return runInDurableObject(ORGS.getByName(`things-${name}-${Math.random()}`), async (instance, state) => {
    const org = instance as unknown as OrgDurableObject;
    const calls: Calls = [];
    const rec = (call: string) => async (...args: unknown[]) => void calls.push([call, ...args]);
    org.out = {
      computer: () => ({ bindMachine: rec("Computer.bindMachine"), start: rec("Computer.start"), stop: rec("Computer.stop"), setAccess: rec("Computer.setAccess"), setSurfaces: rec("Computer.setSurfaces"), changed: rec("Computer.changed"), accessCarry: async () => ({ accessDefault: null, apiAccessDefault: null }), botGrants: async () => [], grantsOfBots: async () => ({}), repositoryForBot: async () => null, givableToBot: async () => null, putBotGrant: async () => ({ grants: [], changes: [] }), removeBotGrant: async () => ({ grants: [], changes: [] }), endBot: rec("Computer.endBot"), gitHubIdentityChanged: async () => ({}) }),
      log: () => ({ setAccess: rec("SessionLog.setAccess"), destroy: rec("SessionLog.destroy"), events: async () => ({ ok: false, code: "not_found" }) as never, accept: async (_p, entry) => ({ ok: true, id: entry.id, duplicate: false, outcome: { state: "waiting" } }) }),
      slack: () => ({ announce: async () => ({ threadKey: "T1:C1:1.2" }), notify: rec("Slack.notify"), sessionGone: rec("Slack.sessionGone"), dropBotApp: async () => ({ ok: true }), botsInSlack: async () => ({}), askOwner: rec("Slack.askOwner") }),
      live: () => ({ publish: async () => ({ head: "" }) }),
      created: rec("usage.created"),
      installationIndexed: rec("installation.indexed"),
      boardRepository: async () => null,
      account: () => null,
      attachments: () => null,
      members: async (people: string[]) => people,
      fetch: (url, init) => fetch(url, init),
    } as OrgOut;
    try {
      return await fn(org, sqlOf(state.storage), calls);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const member = (subject: string): Principal => ({
  org: "org_t",
  subject,
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", `member:${subject}`],
  admin: false,
  credential: { id: "c", expiresAt: null },
});
const A = member("usr_a");
const agent = (session: string): Principal => ({ ...A, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });

const s = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const t = (n: number) => `trk_${String(n).padStart(16, "0")}`;
const prp = (n: number) => `prp_${String(n).padStart(16, "0")}`;
const DAY = 86_400_000;
/** The feed version the fixture's store stood at. */
const VERSION = 50;

function ins(sql: Sql, table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  sql.exec(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...Object.values(row));
}

type Rows = Record<string, unknown>[];
const all = (sql: Sql, table: string, order: string): Rows => sql.exec(`SELECT * FROM ${table} ORDER BY ${order}`);

// The sessions of the fixture, by what they show.
const AG1 = s(1); // the agent of track 1, "Dock": open, kept, named by a person
const AG2 = s(2); // of track 2: done, every thread done
const AG3 = s(3); // of track 3: done, with an open thread
const AG5 = s(5); // of track 5: no name, no threads, no results
const GONE = s(4); // the agent of track 4, whose session no longer exists
const IN_TRACK = s(10); // in track 1, no parent; asks for attention; an open harness ask
const CHILD = s(11); // in track 1, under IN_TRACK; an unseen ready mark with a result
const BY_AGENT = s(12); // in track 1, started by the track's agent; done; a seen ready mark
const THEIRS = s(13); // usr_b's thread in usr_a's track 1
const DEEP_4 = s(14); // under CHILD: the fourth level
const DEEP_5 = s(15); // under DEEP_4: the fifth
const DONE_IN_2 = s(20);
const OPEN_IN_3 = s(30);
const DONE_IN_3 = s(31);
const ORPHAN = s(40); // in track 4
const ORPHAN_CHILD = s(41); // in track 4, under ORPHAN
const MOVED = s(50); // IN_TRACK's child, which a person placed in track 3
const TAKEN_OUT = s(51); // IN_TRACK's child, which a person took out of every track
const OUTSIDE = s(52); // IN_TRACK's child, never in a track, placed by its starter
const LOST_PARENT = s(60); // its parent no longer exists
const START_RAN = s(70); // a start session that ran a turn
const START_CHILD = s(71);
const START_EMPTY = s(80); // a start session with no turn
const EMPTY_CHILD = s(81);
const QUIET = s(90); // no place, quiet for a month
const FRESH = s(91); // no place, active today; a wrap proposal

/** A store as the build before left it, holding every case of work 174 5.1. `at` is the fixture's present. */
function fixture(sql: Sql, at: number): void {
  migrate(sql, BEFORE);
  sql.exec("UPDATE meta SET org = 'org_t', version = ?", VERSION);

  const session = (id: string, o: { owner?: string; role?: string; created?: number; active?: number | null; ran?: boolean; summary?: Record<string, unknown>; title?: string } = {}) => {
    const owner = o.owner ?? "usr_a";
    const ran = o.ran ?? true;
    ins(sql, "session", {
      id,
      owner,
      origin: JSON.stringify({ type: "api", client: null, slack: null }),
      machine: "org_t",
      role: o.role ?? null,
      created_at: o.created ?? at - 2 * DAY,
      created_by: `user:${owner}`,
      title: o.title ?? null,
      summary: JSON.stringify({ ...emptySummary({}, "First words"), ...(ran ? { lastSeq: 12, lastAgentSeq: 9, lastTurn: { id: "turn_1", status: "completed" }, lastText: "Done." } : {}), ...o.summary }),
      version: 10,
      audience: owner === "usr_a" ? "org" : `member:${owner}`,
      last_active_at: o.active === undefined ? at - DAY : o.active,
    });
  };
  const place = (id: string, o: Record<string, unknown> = {}) =>
    ins(sql, "place", { session_id: id, track_id: null, position: 1_000 + Number(id.slice(-4)), placed_by: "user:usr_a", parent_session: null, keep: 0, version: 11, audience: id === THEIRS ? "member:usr_b" : "org", ...o });
  const track = (n: number, agentSession: string, o: Record<string, unknown> = {}) =>
    ins(sql, "track", { id: t(n), owner: "usr_a", name: `Track ${n}`, name_by: "user:usr_a", agent_session: agentSession, position: 100 * n, keep: 0, created_by: "user:usr_a", version: 12, audience: "org", ...o });
  const proposal = (n: number, kind: string, target: string, args: unknown, by = `agent:${target}`) =>
    ins(sql, "proposal", { id: prp(n), kind, target, by, what: `${kind} ${n}`, args: JSON.stringify(args), state: "open", at_seq: 5, version: 13, audience: "org" });

  // Rules 1, 20: an open track, with a stand.
  session(AG1, { role: "track", title: "Dock agent", created: at - 20 * DAY });
  track(1, AG1, { name: "Dock", keep: 1, position: 5, stand: "Two threads running", stand_at: at - DAY });
  // Rule 2: done, nothing open in it.
  session(AG2, { role: "track" });
  track(2, AG2, { done_at: at - 3 * DAY, outcome: "shipped" });
  session(DONE_IN_2);
  place(DONE_IN_2, { track_id: t(2), done_at: at - 4 * DAY, done_by: "user:usr_a", outcome: "merged", earlier_at: at - 4 * DAY });
  // Rule 3: done, with an open thread.
  session(AG3, { role: "track" });
  track(3, AG3, { done_at: at - 3 * DAY, outcome: "dropped" });
  session(OPEN_IN_3);
  place(OPEN_IN_3, { track_id: t(3) });
  session(DONE_IN_3);
  place(DONE_IN_3, { track_id: t(3), done_at: at - 5 * DAY, done_by: "user:usr_a", outcome: "done", earlier_at: at - 5 * DAY });
  // A track whose agent's session is gone, and its threads.
  track(4, GONE);
  session(ORPHAN);
  place(ORPHAN, { track_id: t(4) });
  session(ORPHAN_CHILD);
  place(ORPHAN_CHILD, { track_id: t(4), parent_session: ORPHAN, placed_by: `agent:${ORPHAN}` });
  // Rule 1: a track never named, with nothing in it.
  session(AG5, { role: "track", title: "Its agent's title" });
  track(5, AG5, { name: null, name_by: null, created_by: `agent:${s(99)}` });

  // Rules 4, 12, 14: in a track with no parent; it asks, twice over.
  session(IN_TRACK, { summary: { lastAgentSeq: 9, asks: [{ id: "ask_1", status: "open", createdAt: "2026-01-01T00:00:00.000Z" }, { id: "ask_0", status: "answered", createdAt: "2026-01-01T00:00:00.000Z" }] } });
  place(IN_TRACK, { track_id: t(1), attention: "Which branch?" });
  // Rules 5, 13: under another thread of its track; a ready mark past where its owner read.
  session(CHILD);
  place(CHILD, { track_id: t(1), parent_session: IN_TRACK, placed_by: `agent:${IN_TRACK}`, ready_seq: 7, ready_what: "Pull request: Fix login", ready_result: "res_0000000000000001" });
  ins(sql, "read", { member: "usr_a", session_id: CHILD, read_seq: 3, version: 14, audience: "member:usr_a" });
  ins(sql, "result", { id: "res_0000000000000001", session_id: CHILD, kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix login", version: 15, audience: "org" });
  // Rules 13, 21: started by the track's agent; done, kept, brought back once; its ready mark was seen.
  session(BY_AGENT);
  place(BY_AGENT, {
    track_id: t(1),
    parent_session: AG1,
    placed_by: `agent:${AG1}`,
    position: 77,
    done_at: at - 6 * DAY,
    done_by: "user:usr_a",
    outcome: "merged",
    keep: 1,
    brought_back_at: at - 8 * DAY,
    earlier_at: null,
    ready_seq: 4,
    ready_what: "Seen",
    attention: null,
  });
  ins(sql, "read", { member: "usr_a", session_id: BY_AGENT, read_seq: 6, version: 14, audience: "member:usr_a" });
  // Rule 11: another member's thread in this member's track.
  session(THEIRS, { owner: "usr_b" });
  place(THEIRS, { track_id: t(1), placed_by: "user:usr_b", attention: "Can I merge?" });
  // A chain deeper than the cap.
  session(DEEP_4);
  place(DEEP_4, { track_id: t(1), parent_session: CHILD, placed_by: `agent:${CHILD}` });
  session(DEEP_5);
  place(DEEP_5, { track_id: t(1), parent_session: DEEP_4, placed_by: `agent:${DEEP_4}`, ready_seq: 2, ready_what: "Deep and unread", ready_result: null });
  // Rule 6: a person placed it in another track than its parent's, or in none.
  session(MOVED);
  place(MOVED, { track_id: t(3), parent_session: IN_TRACK });
  session(TAKEN_OUT);
  place(TAKEN_OUT, { parent_session: IN_TRACK });
  session(OUTSIDE);
  place(OUTSIDE, { parent_session: IN_TRACK, placed_by: `agent:${IN_TRACK}` });
  // Rule 7.
  session(LOST_PARENT);
  place(LOST_PARENT, { parent_session: s(999), placed_by: `agent:${s(999)}` });
  // Rule 8.
  session(START_RAN, { role: "start" });
  session(START_CHILD);
  place(START_CHILD, { parent_session: START_RAN, placed_by: `agent:${START_RAN}` });
  // Rule 9.
  session(START_EMPTY, { role: "start", ran: false });
  session(EMPTY_CHILD);
  place(EMPTY_CHILD, { parent_session: START_EMPTY, placed_by: `agent:${START_EMPTY}` });
  // Rule 10.
  session(QUIET, { created: at - 40 * DAY, active: at - 30 * DAY });
  session(FRESH, { created: at - 3 * DAY, active: at - 1_000 });

  // Rules 15 to 18.
  proposal(1, "done", CHILD, {});
  proposal(2, "done", t(1), { outcome: "shipped" }, `agent:${AG1}`);
  proposal(3, "move", LOST_PARENT, { trackId: t(1) });
  proposal(4, "move", OUTSIDE, { trackId: null });
  proposal(5, "wrap", FRESH, { name: "Login" });
  proposal(6, "edit", t(1), { baseRev: 2, text: "Goal, edited", spans: [] }, `agent:${AG1}`);
  // On a track that became no thread: nothing is left to act on.
  proposal(7, "done", t(4), {}, `agent:${GONE}`);
  proposal(8, "move", ORPHAN, { trackId: t(4) });
  ins(sql, "proposal", { id: prp(9), kind: "done", target: OPEN_IN_3, by: `agent:${OPEN_IN_3}`, what: "settled before", args: "{}", state: "dismissed", at_seq: 1, version: 13, audience: "org" });

  // Rule 19.
  ins(sql, "doc", { track_id: t(1), rev: 2, text: "Goal\nShip it", spans: JSON.stringify([{ from: 0, to: 1, by: "user:usr_a" }]), version: 16, audience: "org" });
  ins(sql, "doc_rev", { track_id: t(1), rev: 1, by: "user:usr_a", at: at - 2 * DAY, text: "Goal" });
  ins(sql, "doc_rev", { track_id: t(1), rev: 2, by: `agent:${AG1}`, at: at - DAY, text: "Goal\nShip it" });
  // Rule 22.
  ins(sql, "pref", { member: "usr_a", key: "list.width", value: "320", version: 17, audience: "member:usr_a" });
  ins(sql, "machine", { id: "org_t", state: "running", revision: 3, version: 18, audience: "org" });
  // Rule 23.
  ins(sql, "op", {
    id: "op_0000000000000001",
    at: at - 1_000,
    by: "user:usr_a",
    name: "thread.place",
    args: JSON.stringify({ sid: IN_TRACK, trackId: t(1) }),
    inverse: JSON.stringify({ rows: { [`place:${IN_TRACK}`]: { track_id: null } } }),
    fields: JSON.stringify({ rows: { [`place:${IN_TRACK}`]: { track_id: t(1) } } }),
    session_id: IN_TRACK,
    track_id: t(1),
    version: VERSION,
    audience: "org",
  });
}

/** What each thread needs its person for, read from the store of the build before: `thread reason`. */
function neededBefore(sql: Sql): { set: string[]; settled: string[] } {
  const live = new Set(sql.exec<{ id: string; role: string | null; summary: string }>("SELECT id, role, summary FROM session").map((r) => r.id));
  const became = new Map(sql.exec<{ id: string; agent_session: string }>("SELECT id, agent_session FROM track").filter((r) => live.has(r.agent_session) || sql.exec("SELECT 1 FROM place WHERE track_id = ? AND session_id IN (SELECT id FROM session) LIMIT 1", r.id).length > 0).map((r) => [r.id, r.agent_session]));
  const set: string[] = [];
  const settled: string[] = [];
  for (const p of sql.exec<{ session_id: string; attention: string | null; ready_seq: number | null; ready_what: string | null; owner: string }>(
    "SELECT place.session_id, attention, ready_seq, ready_what, session.owner FROM place JOIN session ON session.id = place.session_id",
  )) {
    if (p.attention !== null) set.push(`${p.session_id} asks: ${p.attention}`);
    const read = sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", p.owner, p.session_id)[0]?.read_seq ?? 0;
    if (p.ready_seq !== null && p.ready_seq > read) set.push(`${p.session_id} ready at ${p.ready_seq}: ${p.ready_what}`);
  }
  for (const p of sql.exec<{ id: string; kind: string; target: string; args: string | null }>("SELECT id, kind, target, args FROM proposal WHERE state = 'open'")) {
    const target = p.target.startsWith("trk_") ? became.get(p.target) : p.target;
    const to = (JSON.parse(p.args ?? "{}") as { trackId?: string | null }).trackId;
    // Rule 17, and a proposal on or into a track that became no thread: settled by the step, not carried.
    if (p.kind === "wrap" || target === undefined || (p.kind === "move" && typeof to === "string" && !became.has(to))) settled.push(p.id);
    else set.push(`${target} proposes ${p.kind} ${p.id}`);
  }
  for (const r of sql.exec<{ id: string; summary: string }>("SELECT id, summary FROM session")) {
    for (const a of (JSON.parse(r.summary) as { asks?: { id: string; status: string }[] }).asks ?? []) if (a.status === "open") set.push(`${r.id} ask ${a.id}`);
  }
  return { set: set.sort(), settled: settled.sort() };
}

/** The same, from the store with needs, notes and parents. */
function neededAfter(sql: Sql): string[] {
  const set: string[] = [];
  for (const n of sql.exec<{ session_id: string; what: string }>("SELECT session_id, what FROM need WHERE state = 'open'")) set.push(`${n.session_id} asks: ${n.what}`);
  for (const n of sql.exec<{ session_id: string; what: string; at_seq: number; owner: string }>("SELECT note.session_id, what, at_seq, session.owner FROM note JOIN session ON session.id = note.session_id")) {
    const read = sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", n.owner, n.session_id)[0]?.read_seq ?? 0;
    if (n.at_seq > read) set.push(`${n.session_id} ready at ${n.at_seq}: ${n.what}`);
  }
  for (const p of sql.exec<{ id: string; kind: string; target: string }>("SELECT proposal.id, kind, target FROM proposal JOIN session ON session.id = proposal.target WHERE state = 'open'")) set.push(`${p.target} proposes ${p.kind} ${p.id}`);
  for (const r of sql.exec<{ id: string; summary: string }>("SELECT id, summary FROM session")) {
    for (const a of (JSON.parse(r.summary) as { asks?: { id: string; status: string }[] }).asks ?? []) if (a.status === "open") set.push(`${r.id} ask ${a.id}`);
  }
  return set.sort();
}

/** The counts of work 174 5.2, from the store of the build before. */
function countsBefore(sql: Sql) {
  const n = (query: string) => sql.exec<{ n: number }>(query)[0]!.n;
  const starts = sql.exec<{ summary: string }>("SELECT summary FROM session WHERE role = 'start'").filter((r) => (JSON.parse(r.summary) as { lastTurn: unknown }).lastTurn === null).length;
  return {
    sessions: n("SELECT COUNT(*) AS n FROM session"),
    turnlessStarts: starts,
    tracks: n("SELECT COUNT(*) AS n FROM track WHERE agent_session IN (SELECT id FROM session)"),
    tracksWithoutAgent: n("SELECT COUNT(*) AS n FROM track WHERE agent_session NOT IN (SELECT id FROM session)"),
    attention: n("SELECT COUNT(*) AS n FROM place WHERE attention IS NOT NULL AND session_id IN (SELECT id FROM session)"),
    unseenReady: n(
      "SELECT COUNT(*) AS n FROM place JOIN session ON session.id = place.session_id WHERE ready_seq > COALESCE((SELECT read_seq FROM read WHERE member = session.owner AND session_id = session.id), 0)",
    ),
  };
}

const thread = (sql: Sql, id: string) =>
  sql.exec<Record<string, unknown>>("SELECT id, owner, audience, role, parent_session, position, placed_by, done_at, done_by, outcome, keep, brought_back_at, earlier_at, thing_since, was_track, title, title_by, blocked FROM session WHERE id = ?", id)[0];

/** What the step wrote, without what differs from one run to the next: the ids it makes and its instant. */
function written(sql: Sql, at: number) {
  const late = (v: unknown) => (typeof v === "number" && v >= at ? "at the step" : v);
  return {
    session: sql
      .exec<Record<string, unknown>>("SELECT id, role, parent_session, position, placed_by, done_at, done_by, outcome, keep, brought_back_at, earlier_at, thing_since, was_track, title, title_by, blocked FROM session ORDER BY id")
      .map((r): Record<string, unknown> => ({ ...r, earlier_at: late(r.earlier_at) })),
    need: sql.exec("SELECT session_id, what, options, state, at_seq, at_call, audience FROM need ORDER BY session_id, what"),
    note: sql.exec("SELECT session_id, what, result_id, at_seq, at_call, audience FROM note ORDER BY session_id, at_seq"),
    proposal: sql.exec("SELECT id, kind, target, args, state FROM proposal ORDER BY id"),
    doc: sql.exec("SELECT track_id, session_id, rev, text, spans FROM doc ORDER BY track_id"),
  };
}

describe("tracks become threads with parents (work 174 5.1)", () => {
  it("every rule, 1 to 23, on a store of the build before", async () => {
    await withActor("rules", async (org, sql, calls) => {
      const at = Date.now();
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name = 'session'")).toEqual([]);
      fixture(sql, at);
      const old = { place: all(sql, "place", "session_id"), track: all(sql, "track", "id"), docRev: all(sql, "doc_rev", "track_id, rev"), read: all(sql, "read", "member, session_id"), pref: all(sql, "pref", "member, key"), machine: all(sql, "machine", "id"), op: all(sql, "op", "id") };
      const created = (id: string) => sql.exec<{ created_at: number }>("SELECT created_at FROM session WHERE id = ?", id)[0]!.created_at;

      // The actor's first use runs the steps it has not run.
      await org.feed(A, {});

      // 1: a track is the thread of its agent.
      expect(thread(sql, AG1)).toMatchObject({ parent_session: null, title: "Dock", title_by: "user:usr_a", was_track: t(1), position: 5, keep: 1, role: null, placed_by: "user:usr_a", done_at: null, outcome: null, earlier_at: null, thing_since: created(AG1) });
      // A track never named keeps its agent's title; with no thread and no result it is not yet a thing.
      expect(thread(sql, AG5)).toMatchObject({ parent_session: null, title: "Its agent's title", title_by: null, was_track: t(5), role: null, thing_since: null, placed_by: `agent:${s(99)}` });
      // 2: done with nothing open.
      expect(thread(sql, AG2)).toMatchObject({ was_track: t(2), done_at: at - 3 * DAY, outcome: "shipped", earlier_at: at - 3 * DAY, done_by: null });
      expect(thread(sql, DONE_IN_2)).toMatchObject({ parent_session: AG2, done_at: at - 4 * DAY, outcome: "merged" });
      // 3: done with an open thread stays open.
      expect(thread(sql, AG3)).toMatchObject({ was_track: t(3), done_at: null, outcome: null, earlier_at: null });
      expect(thread(sql, OPEN_IN_3)).toMatchObject({ parent_session: AG3, done_at: null });
      expect(thread(sql, DONE_IN_3)).toMatchObject({ parent_session: AG3, done_at: at - 5 * DAY, outcome: "done" });
      // A track whose agent's session is gone: a plain thread stands in for it, with no machine, and its threads stay under it.
      expect(thread(sql, GONE)).toMatchObject({ parent_session: null, was_track: t(4), title: "Track 4", role: null, owner: "usr_a", audience: "org", done_at: null, thing_since: created(ORPHAN), blocked: 0 });
      expect(sql.exec("SELECT machine, summary FROM session WHERE id = ?", GONE).map((r) => ({ machine: r.machine, status: (JSON.parse(r.summary as string) as { status: string }).status }))).toEqual([{ machine: "", status: "idle" }]);
      expect(thread(sql, ORPHAN)).toMatchObject({ parent_session: GONE, thing_since: null });
      expect(thread(sql, ORPHAN_CHILD)).toMatchObject({ parent_session: ORPHAN, placed_by: `agent:${ORPHAN}` });
      // 4, 5: in a track; under the track's thread, or under its own parent.
      expect(thread(sql, IN_TRACK)).toMatchObject({ parent_session: AG1, placed_by: "user:usr_a", thing_since: null });
      expect(thread(sql, CHILD)).toMatchObject({ parent_session: IN_TRACK, placed_by: `agent:${IN_TRACK}` });
      // A chain deeper than the cap is kept as it is.
      expect(thread(sql, DEEP_4)).toMatchObject({ parent_session: CHILD });
      expect(thread(sql, DEEP_5)).toMatchObject({ parent_session: DEEP_4 });
      // 6: a person's placement holds over the parent.
      expect(thread(sql, MOVED)).toMatchObject({ parent_session: AG3, placed_by: "user:usr_a" });
      expect(thread(sql, TAKEN_OUT)).toMatchObject({ parent_session: null, placed_by: "user:usr_a" });
      expect(thread(sql, OUTSIDE)).toMatchObject({ parent_session: IN_TRACK });
      // 7: a parent that no longer exists.
      expect(thread(sql, LOST_PARENT)).toMatchObject({ parent_session: null, placed_by: `agent:${s(999)}` });
      // 8: a start session that ran is an ordinary thread, with what it started under it.
      expect(thread(sql, START_RAN)).toMatchObject({ role: null, parent_session: null, placed_by: null, thing_since: created(START_RAN) });
      expect(thread(sql, START_CHILD)).toMatchObject({ parent_session: START_RAN });
      // 9: one that never ran is not copied; what it started is at the top level.
      expect(thread(sql, START_EMPTY)).toMatchObject({ role: "start", parent_session: null, position: 0, placed_by: null });
      expect(thread(sql, EMPTY_CHILD)).toMatchObject({ parent_session: null });
      // 10: no place.
      expect(thread(sql, QUIET)).toMatchObject({ parent_session: null, position: created(QUIET), placed_by: null, keep: 0, done_at: null });
      expect(thread(sql, QUIET)!.earlier_at as number).toBeGreaterThanOrEqual(at);
      expect(thread(sql, FRESH)).toMatchObject({ parent_session: null, position: created(FRESH), placed_by: null, earlier_at: null });
      // 11: another member's thread in the track: under its thread, and no wider.
      expect(thread(sql, THEIRS)).toMatchObject({ parent_session: AG1, owner: "usr_b", audience: "member:usr_b", placed_by: "user:usr_b" });
      expect(sql.exec("SELECT id FROM session WHERE audience != CASE owner WHEN 'usr_a' THEN 'org' ELSE 'member:' || owner END")).toEqual([]);
      // 12: attention is an open need, at the agent's last word.
      // Their ids are ids the routes take, or a migrated need could not be answered.
      for (const r of sql.exec<{ id: string }>("SELECT id FROM need")) expect(isId("nd", r.id), r.id).toBe(true);
      for (const r of sql.exec<{ id: string }>("SELECT id FROM note")) expect(isId("nt", r.id), r.id).toBe(true);
      expect(sql.exec("SELECT session_id, what, options, recommend, holds, state, at_seq, at_call, turn_id, audience FROM need ORDER BY session_id")).toEqual([
        { session_id: IN_TRACK, what: "Which branch?", options: null, recommend: null, holds: null, state: "open", at_seq: 9, at_call: null, turn_id: null, audience: "org" },
        { session_id: THEIRS, what: "Can I merge?", options: null, recommend: null, holds: null, state: "open", at_seq: 9, at_call: null, turn_id: null, audience: "member:usr_b" },
      ]);
      expect(thread(sql, IN_TRACK)).toMatchObject({ blocked: 1 });
      // 13: an unseen ready mark is a note where it was raised; a seen one is not carried.
      expect(sql.exec("SELECT session_id, what, result_id, at_seq, at_call, audience FROM note ORDER BY session_id")).toEqual([
        { session_id: CHILD, what: "Pull request: Fix login", result_id: "res_0000000000000001", at_seq: 7, at_call: null, audience: "org" },
        { session_id: DEEP_5, what: "Deep and unread", result_id: null, at_seq: 2, at_call: null, audience: "org" },
      ]);
      // 14: harness asks stay in the summary.
      expect((JSON.parse(sql.exec<{ summary: string }>("SELECT summary FROM session WHERE id = ?", IN_TRACK)[0]!.summary) as { asks: { id: string }[] }).asks.map((a) => a.id)).toEqual(["ask_1", "ask_0"]);
      // 15 to 18: the open proposals.
      const proposals = Object.fromEntries(sql.exec<{ id: string; target: string; args: string; state: string }>("SELECT id, target, args, state FROM proposal").map((p) => [p.id, { target: p.target, args: JSON.parse(p.args) as unknown, state: p.state }]));
      expect(proposals[prp(1)]).toEqual({ target: CHILD, args: {}, state: "open" });
      expect(proposals[prp(2)]).toEqual({ target: AG1, args: { outcome: "shipped" }, state: "open" });
      expect(proposals[prp(3)]).toEqual({ target: LOST_PARENT, args: { trackId: t(1), parent: AG1, carried: true }, state: "open" });
      expect(proposals[prp(4)]).toEqual({ target: OUTSIDE, args: { trackId: null }, state: "open" });
      expect(proposals[prp(5)]).toMatchObject({ target: FRESH, state: "void" });
      expect(proposals[prp(6)]).toEqual({ target: AG1, args: { baseRev: 2, text: "Goal, edited", spans: [] }, state: "open" });
      expect(proposals[prp(7)]).toMatchObject({ target: GONE, state: "open" });
      expect(proposals[prp(8)]).toMatchObject({ target: ORPHAN, state: "open" });
      expect(proposals[prp(9)]).toMatchObject({ target: OPEN_IN_3, state: "dismissed" });
      // 19: the Doc and its revisions are the thread's, read by the thread or by the track it was.
      // Asked for by the track's id (an older client), the row is keyed by it.
      for (const id of [AG1, t(1), CHILD]) expect(doc(sql, A, id)).toMatchObject({ id: id === t(1) ? t(1) : AG1, sessionId: AG1, rev: 2, text: "Goal\nShip it", spans: [{ from: 0, to: 1, by: "user:usr_a" }] });
      expect(doc(sql, agent(DEEP_5), DEEP_5)).toMatchObject({ id: AG1, rev: 2 });
      expect(docRevisions(sql, A, AG1).map((r) => [r.rev, r.by, r.text])).toEqual([
        [2, `agent:${AG1}`, "Goal\nShip it"],
        [1, "user:usr_a", "Goal"],
      ]);
      // 20: the stand is the thread's, for the clients that still read tracks; 21: a place's fields are carried, unchanged.
      expect(sql.exec("SELECT id, stand, stand_at FROM session WHERE stand IS NOT NULL OR stand_at IS NOT NULL")).toEqual([{ id: AG1, stand: "Two threads running", stand_at: at - DAY }]);
      expect(thread(sql, BY_AGENT)).toMatchObject({ parent_session: AG1, placed_by: `agent:${AG1}`, position: 77, done_at: at - 6 * DAY, done_by: "user:usr_a", outcome: "merged", keep: 1, brought_back_at: at - 8 * DAY, earlier_at: null });
      // 22: what the step does not touch; a result is dated by its session.
      expect(all(sql, "read", "member, session_id")).toEqual(old.read);
      expect(all(sql, "pref", "member, key")).toEqual(old.pref);
      expect(all(sql, "machine", "id")).toEqual(old.machine);
      expect(sql.exec("SELECT id, session_id, kind, ref, title, created_at FROM result")).toEqual([{ id: "res_0000000000000001", session_id: CHILD, kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix login", created_at: created(CHILD) }]);
      // 23: ops are untouched, and one from before has no inverse.
      expect(sql.exec("SELECT id, at, by, name, args, inverse, fields, session_id, track_id, undone_by, version, audience FROM op")).toEqual(old.op.map(({ at_seq: _s, at_call: _c, turn_id: _t, ...r }) => r));
      expect(await org.mutate(A, { name: "undo", args: { opId: "op_0000000000000001" } })).toMatchObject({ error: { code: "refused", reason: "no_inverse" } });
      // It adds and copies: what the build before reads of tracks and places is as it was.
      expect(all(sql, "place", "session_id")).toEqual(old.place);
      expect(all(sql, "track", "id")).toEqual(old.track);
      expect(all(sql, "doc_rev", "track_id, rev")).toEqual(old.docRev);
      expect(sql.exec("SELECT track_id FROM doc")).toEqual([{ track_id: t(1) }]);

      // The feed: every row is past the old version, the floor is raised, and no place or track is sent.
      const meta = sql.exec<{ version: number; floor: number; things: number }>("SELECT version, floor, things FROM meta")[0]!;
      expect(meta.things).toBeGreaterThan(VERSION);
      expect(meta.floor).toBe(meta.things);
      expect(sql.exec("SELECT COUNT(*) AS n FROM session WHERE version <= ?", VERSION)).toEqual([{ n: 0 }]);
      expect(await org.feed(A, { after: cursor.encode("f", [VERSION]) })).toEqual({ reset: true, cursor: null });
      // A tab of the build before, open across the step: its cursor is reset, and what it reads then is
      // tracks and places, each thread in the track it was in and the stand where it was.
      expect(await org.feed(A, { after: cursor.encode("f", [VERSION]), legacy: true })).toEqual({ reset: true, cursor: null });
      const before = await org.feed(A, { legacy: true });
      if ("reset" in before) throw new Error("reset");
      const sent = (kind: string) => Object.fromEntries(before.rows.filter((r) => r.kind === kind).map((r) => [r.id, r as Record<string, unknown>]));
      expect(sent("track")[t(1)]).toMatchObject({ agentSession: AG1, name: "Dock", stand: "Two threads running", standAt: new Date(at - DAY).toISOString(), keep: true });
      expect(sent("track")[t(3)]).toMatchObject({ stand: null, standAt: null });
      const was = new Map((old.place as { session_id: string; track_id: string | null }[]).map((p) => [p.session_id, p.track_id]));
      const listed = Object.values(sent("place")).filter((p) => was.has(p.id as string));
      expect(listed.length).toBeGreaterThan(10);
      for (const p of listed) expect(p.trackId, p.id as string).toBe(was.get(p.id as string));
      // Under a thread of the track, as the build before listed them: in it when placed in it, loose when not.
      expect([CHILD, DEEP_4, DEEP_5, OUTSIDE].map((id) => sent("place")[id]!.trackId)).toEqual([t(1), t(1), t(1), null]);
      expect(sent("place")[OUTSIDE]).toMatchObject({ parentSession: IN_TRACK });
      // A client of now is sent no stand.
      const snapshot = await org.feed(A, {});
      if ("reset" in snapshot) throw new Error("reset");
      expect(JSON.stringify(snapshot.rows)).not.toContain("Two threads running");
      expect([...new Set(snapshot.rows.map((r) => r.kind))].sort()).toEqual(["doc", "machine", "need", "note", "op", "pref", "proposal", "read", "result", "session"]);
      // The start session nothing was sent to is not a thread; the alarm removes it by the ordinary delete.
      expect(snapshot.rows.filter((r) => r.kind === "session" && (r as { role?: unknown }).role !== null).map((r) => [r.id, (r as { role?: unknown }).role])).toEqual([[START_EMPTY, "start"]]);
      // Of the two top-level ones out of the snapshot, how many are Done: the list counts those under Done, the rest under Earlier.
      const out = sql.exec<{ id: string; done: number }>("SELECT id, done_at IS NOT NULL AS done FROM session WHERE earlier_at IS NOT NULL AND parent_session IS NULL");
      const doneOut = out.filter((r) => r.done === 1).map((r) => r.id).sort();
      expect(snapshot.counts).toEqual({ earlier: 4, trackEarlier: {}, parentEarlier: { [AG2]: 1, [AG3]: 1 }, doneEarlier: doneOut.length });
      const page = async (done: boolean) => (await org.threads(A, { earlier: true, done })).rows.filter((r) => r.kind === "session" && (r as { parentSession?: unknown }).parentSession === null).map((r) => r.id).sort();
      expect(await page(true)).toEqual(doneOut);
      expect(await page(false)).toEqual(out.filter((r) => r.done === 0).map((r) => r.id).sort());
      expect(doneOut.length).toBeGreaterThan(0);
      await org.alarm();
      expect(thread(sql, START_EMPTY)).toBeUndefined();
      expect(sql.exec("SELECT id FROM session WHERE role IS NOT NULL")).toEqual([]);
      expect(calls.filter((c) => c[0] === "SessionLog.destroy" || c[0] === "Computer.stop").map((c) => c[0]).sort()).toEqual(["Computer.stop", "SessionLog.destroy"]);
      expect(thread(sql, EMPTY_CHILD)).toMatchObject({ parent_session: null });
    });
  });

  it("an empty track whose agent's session is gone becomes no thread", async () => {
    await withActor("empty", async (org, sql) => {
      fixture(sql, Date.now());
      ins(sql, "track", { id: t(77), owner: "usr_a", name: "Nothing in it", name_by: "user:usr_a", agent_session: s(77), position: 7, keep: 0, created_by: "user:usr_a", version: 12, audience: "org" });
      await org.feed(A, {});
      expect(sql.exec("SELECT id FROM session WHERE was_track = ? OR id = ?", t(77), s(77))).toEqual([]);
    });
  });

  it("stamps 500 rows to a version", async () => {
    await withActor("stamp", async (org, sql) => {
      fixture(sql, Date.now());
      for (let i = 0; i < 1_200; i += 1) {
        const id = `cs_B${String(i).padStart(15, "0")}`;
        ins(sql, "session", { id, owner: "usr_a", origin: "{}", machine: "org_t", created_at: 1, created_by: "user:usr_a", summary: JSON.stringify(emptySummary({}, null)), version: 9, audience: "org" });
        if (i % 2 === 0) ins(sql, "place", { session_id: id, position: i, placed_by: "user:usr_a", attention: "Look", version: 9, audience: "org" });
      }
      await org.feed(A, {});
      const per = sql.exec<{ version: number; n: number }>(
        `SELECT version, SUM(n) AS n FROM (SELECT version, COUNT(*) AS n FROM session GROUP BY version UNION ALL SELECT version, COUNT(*) FROM need GROUP BY version
           UNION ALL SELECT version, COUNT(*) FROM note GROUP BY version UNION ALL SELECT version, COUNT(*) FROM proposal WHERE version > ${VERSION} GROUP BY version
           UNION ALL SELECT version, COUNT(*) FROM doc GROUP BY version) GROUP BY version ORDER BY version`,
      );
      expect(per.length).toBeGreaterThan(3);
      expect(Math.max(...per.map((r) => r.n))).toBe(500);
      expect(per[0]!.version).toBe(VERSION + 1);
      expect(sql.exec("SELECT version, floor FROM meta")).toEqual([{ version: per.at(-1)!.version, floor: per.at(-1)!.version }]);
      expect(sql.exec("SELECT COUNT(*) AS n FROM need")).toEqual([{ n: 602 }]);
    });
  });
});

describe("the checks of the migration (work 174 5.2)", () => {
  it("nothing needing the person is lost: the (thread, reason) set is the same before and after", async () => {
    await withActor("needs", async (org, sql) => {
      fixture(sql, Date.now());
      const before = neededBefore(sql);
      // The fixture has every reason: attention, an unseen ready mark, each kind of proposal, a harness ask.
      for (const reason of [" asks: ", " ready at ", " proposes done ", " proposes move ", " proposes edit ", " ask "]) expect(before.set.some((r) => r.includes(reason)), reason).toBe(true);
      expect(before.set).toHaveLength(12);
      await org.feed(A, {});
      expect(neededAfter(sql)).toEqual(before.set);
      // What it settles instead of carrying: the wrap (rule 17). What was on or into the track whose agent is gone is carried to its stand-in.
      expect(before.settled).toEqual([prp(5)]);
      expect(sql.exec("SELECT id FROM proposal WHERE state = 'void' ORDER BY id").map((r) => r.id)).toEqual(before.settled);
      // The same again once the start sessions that never ran are removed.
      await org.alarm();
      expect(neededAfter(sql)).toEqual(before.set);
    });
  });

  it("the rehearsal (scripts/rehearse-things.ts) passes every check on the fixture, and fails on a store that lost something", async () => {
    await withActor("rehearsal", async (_org, sql) => {
      fixture(sql, Date.now());
      const checks = rehearse(sql);
      expect(checks.filter((c) => !c.pass), report(checks)).toEqual([]);
      expect(checks.length).toBeGreaterThanOrEqual(12);
      expect(() => rehearse(sql)).toThrow("already copied");
    });
    await withActor("rehearsal-lost", async (_org, sql) => {
      fixture(sql, Date.now());
      // A store on which the step loses a proposal it should carry: the check says which.
      sql.exec("CREATE TRIGGER lose AFTER UPDATE OF target ON proposal BEGIN UPDATE proposal SET state = 'void' WHERE id = NEW.id; END");
      const checks = rehearse(sql);
      const failed = checks.filter((c) => !c.pass);
      expect(failed.map((c) => c.name)).toEqual(["nothing needing the person is lost: (thread, reason) before = after"]);
      expect(failed[0]!.differs.every((d) => d.startsWith("lost: ") && d.includes(" proposes "))).toBe(true);
      expect(report(checks)).toContain("1 of ");
    });
  });

  it("the counts of a store: tracks, attention marks, unseen ready marks, sessions", async () => {
    await withActor("counts", async (org, sql) => {
      fixture(sql, Date.now());
      const before = countsBefore(sql);
      expect(before).toEqual({ sessions: 25, turnlessStarts: 1, tracks: 4, tracksWithoutAgent: 1, attention: 2, unseenReady: 2 });
      await org.feed(A, {});
      const n = (query: string) => sql.exec<{ n: number }>(query)[0]!.n;
      // Every track is a thread: the one whose agent is gone by a stand-in, one row more.
      expect(n("SELECT COUNT(*) AS n FROM session WHERE was_track IS NOT NULL")).toBe(before.tracks + before.tracksWithoutAgent);
      expect(n("SELECT COUNT(DISTINCT was_track) AS n FROM session")).toBe(before.tracks + before.tracksWithoutAgent);
      expect(n("SELECT COUNT(*) AS n FROM need")).toBe(before.attention);
      expect(n("SELECT COUNT(*) AS n FROM note")).toBe(before.unseenReady);
      // Until the alarm, the turnless start sessions are rows that are no threads.
      expect(n("SELECT COUNT(*) AS n FROM session WHERE role IS NULL")).toBe(before.sessions + before.tracksWithoutAgent - before.turnlessStarts);
      await org.alarm();
      expect(n("SELECT COUNT(*) AS n FROM session")).toBe(before.sessions + before.tracksWithoutAgent - before.turnlessStarts);
      // Every thread's parent is a thread, and none is its own ancestor.
      expect(sql.exec("SELECT id FROM session WHERE parent_session IS NOT NULL AND parent_session NOT IN (SELECT id FROM session)")).toEqual([]);
      const parent = new Map(sql.exec<{ id: string; parent_session: string | null }>("SELECT id, parent_session FROM session").map((r) => [r.id, r.parent_session]));
      for (const id of parent.keys()) {
        const seen = new Set([id]);
        for (let up = parent.get(id) ?? null; up !== null; up = parent.get(up) ?? null) {
          expect(seen.has(up), `${id} is above itself`).toBe(false);
          seen.add(up);
        }
      }
    });
  });

  it("after the step, Done on what was a track closes what its owner reaches under it, and the reply's op undoes all of it", async () => {
    await withActor("done", async (org, sql) => {
      fixture(sql, Date.now());
      await org.feed(A, {});
      const open = () => sql.exec<{ id: string }>("SELECT id FROM session WHERE done_at IS NULL ORDER BY id").map((r) => r.id);
      const before = open();
      const done = await org.mutate(A, { name: "track.done", args: { tid: t(1), outcome: "shipped" } });
      if ("error" in done) throw new Error(JSON.stringify(done));
      expect(done.opId).toMatch(/^op_/);
      // Every open thread under it that usr_a reaches: usr_b's private thread stays open.
      const closed = before.filter((id) => !open().includes(id));
      expect(closed).toEqual([AG1, IN_TRACK, CHILD, DEEP_4, DEEP_5, OUTSIDE].sort());
      expect(open()).toContain(THEIRS);
      expect(sql.exec("SELECT state FROM need WHERE session_id = ?", THEIRS)).toEqual([{ state: "open" }]);
      expect(await org.mutate(A, { name: "undo", args: { opId: done.opId } })).toMatchObject({ protocol: 1 });
      expect(open()).toEqual(before);
    });
  });

  it("after the step, deleting what was a track with its threads leaves a thread its owner cannot reach, at the top level of that thread's owner", async () => {
    await withActor("delete", async (org, sql) => {
      fixture(sql, Date.now());
      await org.feed(A, {});
      const under = sql.exec<{ id: string }>("SELECT id FROM session WHERE parent_session = ? ORDER BY id", AG1).map((r) => r.id);
      expect(under).toContain(THEIRS);
      // The choice names what usr_a sees, never usr_b's private thread.
      const choice = (await org.mutate(A, { name: "thread.delete", args: { sid: AG1 } })) as { error: { code: string; reason: string; threads: string[] } };
      expect(choice).toMatchObject({ error: { code: "refused", reason: "choose_threads" } });
      expect([...choice.error.threads].sort()).toEqual(under.filter((id) => id !== THEIRS));
      expect(await org.mutate(A, { name: "thread.delete", args: { sid: AG1, threads: "delete" } })).toMatchObject({ protocol: 1 });
      const left = (ids: string[]) => sql.exec<{ id: string }>(`SELECT id FROM session WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids).map((r) => r.id);
      expect(left([AG1, IN_TRACK, BY_AGENT, CHILD, DEEP_4, DEEP_5, OUTSIDE, THEIRS])).toEqual([THEIRS]);
      // It is whole: its owner's, private, its question still open, and now at the top level.
      expect(thread(sql, THEIRS)).toMatchObject({ parent_session: null, owner: "usr_b", audience: "member:usr_b", done_at: null });
      expect(sql.exec("SELECT state FROM need WHERE session_id = ?", THEIRS)).toEqual([{ state: "open" }]);
      const theirs = (await org.feed(member("usr_b"), {})) as { rows: { kind: string; id: string; parentSession?: string | null }[] };
      expect(theirs.rows.find((r) => r.kind === "session" && r.id === THEIRS)).toMatchObject({ parentSession: null });
    });
  });

  it("a move the step carried is accepted whatever the depth; one proposed after it is refused when it would be too deep", async () => {
    await withActor("carried-move", async (org, sql) => {
      fixture(sql, Date.now());
      // Offered before the step: START_RAN, with START_CHILD under it, into track 1.
      ins(sql, "proposal", { id: prp(20), kind: "move", target: START_RAN, by: `agent:${START_RAN}`, what: "Belongs in Dock", args: JSON.stringify({ trackId: t(1) }), state: "open", at_seq: 5, version: 13, audience: "org" });
      await org.feed(A, {});
      // A third level under it: under what was track 1 the chain is four deep, one past the cap.
      expect(await org.mutate(A, { name: "thread.place", args: { sid: FRESH, parent: START_CHILD } })).toMatchObject({ protocol: 1 });
      expect(await org.mutate(A, { name: "thread.place", args: { sid: START_RAN, parent: AG1 } })).toMatchObject({ error: { code: "refused", reason: "too_deep" } });
      // The same move, proposed now, is not offered.
      expect(await org.mutate(agent(START_RAN), { name: "proposal.create", args: { proposalId: prp(21), kind: "move", target: START_RAN, what: "Again", args: { parent: AG1 } } })).toMatchObject({ error: { code: "refused", reason: "too_deep" } });
      expect(await org.mutate(agent(START_RAN), { name: "proposal.create", args: { proposalId: prp(21), kind: "move", target: START_RAN, what: "Again", args: { parent: AG1, carried: true } } })).toMatchObject({ error: { code: "invalid_request" } });
      // The carried one is accepted, and its chain goes with it.
      const accepted = await org.mutate(A, { name: "proposal.accept", args: { proposalId: prp(20) } });
      expect(accepted).toMatchObject({ protocol: 1 });
      const parent = (id: string) => sql.exec<{ parent_session: string | null }>("SELECT parent_session FROM session WHERE id = ?", id)[0]!.parent_session;
      expect([parent(START_RAN), parent(START_CHILD), parent(FRESH)]).toEqual([AG1, START_RAN, START_CHILD]);
      expect(sql.exec("SELECT state FROM proposal WHERE id = ?", prp(20))).toEqual([{ state: "accepted" }]);
      // Undo puts it back.
      if ("error" in accepted) throw new Error("accept");
      expect(await org.mutate(A, { name: "undo", args: { opId: accepted.opId } })).toMatchObject({ protocol: 1 });
      expect(parent(START_RAN)).toBeNull();
    });
  });

  it("a usage row still owed from the build before does not hold back what its session is sent", async () => {
    await withActor("usage", async (org, sql, calls) => {
      fixture(sql, Date.now());
      // As the build before owed them: the usage row in the session's own group, ahead of a turn for it.
      const owe = (call: string, body: unknown) => ins(sql, "_owed", { grp: FRESH, call, body: JSON.stringify(body), at: 0 });
      owe("usage.created", { sessionId: FRESH, createdAt: 1 });
      owe("SessionLog.accept", { sessionId: FRESH, id: "msg_1", kind: "turn", body: { input: "hello" } });
      const out = org.out;
      org.out = {
        ...out,
        created: async () => {
          throw new Error("no such table: session_creations");
        },
        log: (sessionId) => ({ ...out.log(sessionId), accept: async (_p, entry) => (calls.push(["SessionLog.accept", entry.id]), { ok: true, id: entry.id, duplicate: false, outcome: { state: "waiting" } }) }),
      } as OrgOut;
      await org.feed(A, {});
      await org.drain();
      expect(calls).toContainEqual(["SessionLog.accept", "msg_1"]);
      // The usage row is still owed, by itself, to be tried again.
      expect(sql.exec("SELECT grp, call, tries FROM _owed WHERE grp LIKE '%' || ?", FRESH)).toEqual([{ grp: `usage:${FRESH}`, call: "usage.created", tries: 1 }]);
    });
  });

  it("is idempotent: the step run again, by itself or by completeFolded, changes nothing", async () => {
    await withActor("twice", async (org, sql) => {
      const at = Date.now();
      fixture(sql, at);
      await org.feed(A, {});
      const tables = ["session", "need", "note", "proposal", "doc", "doc_rev", "place", "track", "meta", "op", "read", "result", "gone"];
      const dump = () => Object.fromEntries(tables.map((table) => [table, all(sql, table, "1, 2")]));
      const first = dump();
      addThings(sql);
      completeFolded(sql);
      migrate(sql, STEPS);
      expect(dump()).toEqual(first);
      expect(sql.exec("SELECT applied FROM _migrations")).toEqual([{ applied: STEPS.length }]);

      // Were the mark that it ran lost, the copy would write the same threads, needs and notes again, not more.
      const logical = written(sql, at);
      sql.exec("UPDATE meta SET things = NULL");
      addThings(sql);
      expect(written(sql, at)).toEqual(logical);
      expect(sql.exec<{ things: number }>("SELECT things FROM meta")[0]!.things).toBeGreaterThan(first.meta![0]!.things as number);
    });
  });

  it("a store copied before the stand had a column (a development stack) is given its tracks' stands, once", async () => {
    await withActor("stand-late", async (org, sql) => {
      const at = Date.now();
      fixture(sql, at);
      await org.feed(A, {});
      sql.exec("ALTER TABLE session DROP COLUMN stand");
      sql.exec("ALTER TABLE session DROP COLUMN stand_at");
      completeFolded(sql);
      expect(sql.exec("SELECT id, stand, stand_at FROM session WHERE stand IS NOT NULL OR stand_at IS NOT NULL")).toEqual([{ id: AG1, stand: "Two threads running", stand_at: at - DAY }]);
      // A stand written since is not written over by the track's of before.
      await org.mutate(A, { name: "track.set_stand", args: { tid: t(1), stand: "Merged" } });
      completeFolded(sql);
      expect(sql.exec("SELECT stand FROM session WHERE id = ?", AG1)).toEqual([{ stand: "Merged" }]);
    });
  });

  it("the restore path: a store that counts more steps than there are is completed by completeFolded, to the same threads", async () => {
    const at = Date.now();
    const byCount = await withActor("by-count", async (org, sql) => {
      fixture(sql, at);
      await org.feed(A, {});
      return written(sql, at);
    });
    const restored = await withActor("restored", async (org, sql) => {
      fixture(sql, at);
      // As a store restored from before the fold: no step of the list is run for it.
      sql.exec("UPDATE _migrations SET applied = 40");
      await org.feed(A, {});
      expect(sql.exec("SELECT applied FROM _migrations")).toEqual([{ applied: 40 }]);
      expect(sql.exec<{ things: number | null }>("SELECT things FROM meta")[0]!.things).toBeGreaterThan(VERSION);
      const again = written(sql, at);
      // And every later use runs it again.
      completeFolded(sql);
      expect(written(sql, at)).toEqual(again);
      return again;
    });
    expect(restored).toEqual(byCount);
    expect(restored.need).toHaveLength(2);
    expect(restored.session.filter((r) => r.was_track !== null)).toHaveLength(5);
  });

  it("a copy that throws is rolled back whole: the store is as the build before left it, and every call fails with the copy's error", async () => {
    await withActor("throws", async (org, sql) => {
      fixture(sql, Date.now());
      // A row no shipped build writes: a place whose `placed_by` is not text. The copy reads it as text (rule 6) and throws.
      sql.exec("UPDATE place SET placed_by = x'00' WHERE session_id = ?", OUTSIDE);
      const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
      // Everything of the build before: its rows, and each table's columns.
      const dump = () => Object.fromEntries(tables.map((table) => [table, { columns: sql.exec(`PRAGMA table_info(${table})`), rows: all(sql, table, "1, 2") }]));
      const before = dump();

      // The step, as `migrate` runs it: the steps before it stay (needs and notes, which only add), the copy's does not.
      expect(() => migrate(sql, STEPS)).toThrow(/startsWith/);
      expect(sql.exec("SELECT applied FROM _migrations")).toEqual([{ applied: STEPS.indexOf(addThings) }]);
      const after = dump();
      for (const table of tables.filter((t) => !["_migrations", "op", "result"].includes(t))) expect(after[table], table).toEqual(before[table]);
      // What the step before the copy did stays: `op.cause`, and a result's `created_at` where the fixture wrote none.
      expect(after.op!.rows).toEqual(before.op!.rows.map((r) => ({ ...r, cause: null })));
      expect(after.result!.rows.map((r) => ({ ...r, created_at: null }))).toEqual(before.result!.rows.map((r) => ({ ...r, created_at: null })));
      expect(sql.exec("SELECT name FROM pragma_table_info('session') WHERE name IN ('parent_session', 'was_track')")).toEqual([]);
      expect(sql.exec("SELECT name FROM pragma_table_info('meta') WHERE name = 'things'")).toEqual([]);

      // The Org: every call fails with the copy's error, the second as the first (none runs on the store half migrated).
      await expect(org.feed(A, {})).rejects.toThrow(/startsWith/);
      await expect(org.feed(A, {})).rejects.toThrow(/startsWith/);
      await expect(org.mutate(A, { name: "thread.done", args: { sid: IN_TRACK } })).rejects.toThrow(/startsWith/);
      expect(dump()).toEqual(after);

      // The steps of the build before still open it (a revert), and with the row put right this build migrates it.
      migrate(sql, BEFORE);
      expect(dump()).toEqual(after);
      sql.exec("UPDATE place SET placed_by = ? WHERE session_id = ?", `agent:${IN_TRACK}`, OUTSIDE);
      await org.feed(A, {});
      expect(sql.exec("SELECT applied FROM _migrations")).toEqual([{ applied: STEPS.length }]);
      expect(sql.exec<{ things: number | null }>("SELECT things FROM meta")[0]!.things).toBeGreaterThan(VERSION);
    });
  });

  it("records when the copy ran, and the steps of the build before open the store after it, changing nothing", async () => {
    await withActor("way-back", async (org, sql) => {
      const from = Date.now();
      fixture(sql, from);
      const kept = () => ({ place: all(sql, "place", "session_id"), track: all(sql, "track", "id") });
      const before = kept();
      await org.feed(A, {});
      // The time to restore this store to a point before (the object's point-in-time recovery).
      const at = sql.exec<{ things_at: number }>("SELECT things_at FROM meta")[0]!.things_at;
      expect(at).toBeGreaterThanOrEqual(from);
      expect(at).toBeLessThanOrEqual(Date.now());
      expect(kept()).toEqual(before);

      // What a revert runs: it counts fewer steps than the store, runs none, and leaves the count.
      const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
      const dump = () => Object.fromEntries(tables.map((table) => [table, all(sql, table, "1, 2")]));
      const migrated = dump();
      migrate(sql, BEFORE);
      expect(sql.exec("SELECT applied FROM _migrations")).toEqual([{ applied: STEPS.length }]);
      expect(dump()).toEqual(migrated);
      // And this build again: the copy does not run a second time.
      completeFolded(sql);
      expect(dump()).toEqual(migrated);
    });
  });

  it("a store that already has needs (the stage before) keeps them, and gets no second need for the same thread", async () => {
    await withActor("staged", async (org, sql) => {
      const at = Date.now();
      fixture(sql, at);
      // The build with needs and without parents ran here: it wrote a need beside the old mark.
      migrate(sql, STEPS.slice(0, STEPS.indexOf(addNeeds) + 1));
      ins(sql, "need", { id: "nd_0000000000000001", session_id: IN_TRACK, what: "Which branch?", state: "open", at_seq: 9, at_call: "call_1", created_at: at - 1_000, version: VERSION, audience: "org" });
      ins(sql, "note", { id: "nt_0000000000000001", session_id: CHILD, what: "Pull request: Fix login", result_id: "res_0000000000000001", at_seq: 7, created_at: at - 1_000, version: VERSION, audience: "org" });
      await org.feed(A, {});
      expect(sql.exec("SELECT id, session_id FROM need WHERE session_id = ?", IN_TRACK)).toEqual([{ id: "nd_0000000000000001", session_id: IN_TRACK }]);
      expect(sql.exec("SELECT id FROM note WHERE session_id = ?", CHILD)).toEqual([{ id: "nt_0000000000000001" }]);
      expect(sql.exec("SELECT COUNT(*) AS n FROM need")).toEqual([{ n: 2 }]);
      expect(sql.exec("SELECT COUNT(*) AS n FROM note")).toEqual([{ n: 2 }]);
    });
  });
});
