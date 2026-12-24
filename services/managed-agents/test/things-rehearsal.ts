// The rehearsal of the step that makes tracks threads with parents (work 174 5.1), with the checks of
// 5.2 as pass or fail with counts. It runs over any `Sql`: the fixture in org-things-migration.test.ts,
// and a copy of a real store through scripts/rehearse-things.ts. What it reports names ids and counts
// only, never a title, a need's words or a Doc's text.

import type { Sql } from "../src/durable/sql.js";
import { migrate } from "../src/durable/migrations.js";
import { project } from "../src/actors/org/legacy-projection.js";
import { completeFolded, STEPS } from "../src/actors/org/schema.js";

export interface Check {
  name: string;
  pass: boolean;
  counts: Record<string, number>;
  /** Ids of what differs, at most `SAMPLE` of them. */
  differs: string[];
}

const SAMPLE = 20;
const check = (name: string, counts: Record<string, number>, differs: string[]): Check => ({ name, pass: differs.length === 0, counts: { ...counts, differs: differs.length }, differs: differs.slice(0, SAMPLE) });
const n = (sql: Sql, query: string, ...args: unknown[]) => sql.exec<{ n: number }>(query, ...args)[0]!.n;
const has = (sql: Sql, table: string) => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).length > 0;
const columns = (sql: Sql, table: string) => sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);

type Reason = { key: string; show: string };
const diff = (before: Reason[], after: Reason[]): string[] => {
  const a = new Set(after.map((r) => r.key));
  const b = new Set(before.map((r) => r.key));
  return [...before.filter((r) => !a.has(r.key)).map((r) => `lost: ${r.show}`), ...after.filter((r) => !b.has(r.key)).map((r) => `new: ${r.show}`)];
};

/** The harness asks open in each session's summary: the same read before and after. */
function asks(sql: Sql): Reason[] {
  const out: Reason[] = [];
  for (const r of sql.exec<{ id: string; summary: string }>("SELECT id, summary FROM session")) {
    for (const a of (JSON.parse(r.summary) as { asks?: { id: string; status: string }[] }).asks ?? []) if (a.status === "open") out.push({ key: `${r.id} ask ${a.id}`, show: `${r.id} ask ${a.id}` });
  }
  return out;
}

/** What the store of the build before says, read before the step runs. */
function readBefore(sql: Sql) {
  const live = new Set(sql.exec<{ id: string }>("SELECT id FROM session").map((r) => r.id));
  const tracks = sql.exec<{ id: string; agent_session: string; stand: string | null; stand_at: number | null; keep: number; position: number; done_at: number | null }>("SELECT id, agent_session, stand, stand_at, keep, position, done_at FROM track");
  const places = sql.exec<{ session_id: string; track_id: string | null; attention: string | null; ready_seq: number | null; ready_what: string | null; owner: string }>(
    "SELECT place.session_id, track_id, attention, ready_seq, ready_what, session.owner FROM place JOIN session ON session.id = place.session_id",
  );
  const threadsIn = new Map<string, number>();
  for (const p of places) if (p.track_id !== null) threadsIn.set(p.track_id, (threadsIn.get(p.track_id) ?? 0) + 1);
  // A track becomes a thread when its agent's session is there, or a thread of it is (a stand-in is made).
  const became = new Map(tracks.filter((t) => live.has(t.agent_session) || threadsIn.has(t.id)).map((t) => [t.id, t]));
  const standIns = [...became.values()].filter((t) => !live.has(t.agent_session)).length;

  const needs: Reason[] = [];
  let attention = 0;
  let unseenReady = 0;
  for (const p of places) {
    if (p.attention !== null) {
      attention += 1;
      needs.push({ key: `${p.session_id} asks: ${p.attention}`, show: `${p.session_id} asks` });
    }
    const read = sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", p.owner, p.session_id)[0]?.read_seq ?? 0;
    if (p.ready_seq !== null && p.ready_seq > read) {
      unseenReady += 1;
      needs.push({ key: `${p.session_id} ready at ${p.ready_seq}: ${p.ready_what}`, show: `${p.session_id} ready at ${p.ready_seq}` });
    }
  }
  const settled: string[] = [];
  for (const p of sql.exec<{ id: string; kind: string; target: string; args: string | null }>("SELECT id, kind, target, args FROM proposal WHERE state = 'open'")) {
    const target = p.target.startsWith("trk_") ? became.get(p.target)?.agent_session : live.has(p.target) ? p.target : undefined;
    const to = (JSON.parse(p.args ?? "{}") as { trackId?: string | null }).trackId;
    // Rule 17 (a wrap), and a proposal on or into what became no thread: settled by the step, not carried.
    if (p.kind === "wrap" || target === undefined || (p.kind === "move" && typeof to === "string" && !became.has(to))) settled.push(p.id);
    else needs.push({ key: `${target} proposes ${p.kind} ${p.id}`, show: `${target} proposes ${p.kind} ${p.id}` });
  }
  needs.push(...asks(sql));

  const turnlessStarts = sql.exec<{ summary: string }>("SELECT summary FROM session WHERE role = 'start'").filter((r) => {
    const v = JSON.parse(r.summary) as { lastTurn?: unknown; activeTurnId?: unknown; lastText?: unknown; queued?: unknown[]; inbox?: unknown[] };
    return (v.lastTurn ?? null) === null && (v.activeTurnId ?? null) === null && (v.lastText ?? null) === null && !v.queued?.length && !v.inbox?.length;
  }).length;
  const meta = sql.exec<{ version: number }>("SELECT version FROM meta WHERE k = 1")[0]!;
  const frozen = (table: string) => JSON.stringify(sql.exec(`SELECT * FROM ${table} ORDER BY 1, 2`));
  return {
    version: meta.version,
    sessions: live.size,
    tracks: tracks.length,
    became,
    standIns,
    attention,
    unseenReady,
    turnlessStarts,
    needs,
    settled,
    places: new Map(places.map((p) => [p.session_id, p.track_id])),
    frozen: { place: frozen("place"), track: frozen("track"), op: JSON.stringify(sql.exec("SELECT id, name, args, inverse, fields, session_id, track_id, undone_by, version FROM op ORDER BY id")) },
  };
}

/** Every table's rows but the feed's own bookkeeping the step is allowed to move on a second run: none. */
const everything = (sql: Sql) =>
  JSON.stringify(
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")
      .map((t) => [t.name, sql.exec(`SELECT * FROM "${t.name}" ORDER BY 1, 2`)]),
  );

/**
 * Run the steps a store of the build before has not run, then `completeFolded` as every start of the
 * Org does, and check the result against what the store said before. Throws when the store is not one
 * of the build before (no `place`, or already copied): there is nothing to rehearse on it.
 */
export function rehearse(sql: Sql): Check[] {
  if (!has(sql, "session") || !has(sql, "place") || !has(sql, "track")) throw new Error("not an Org store of the build before: it has no session, place or track table");
  if (columns(sql, "meta").includes("things") && sql.exec<{ things: number | null }>("SELECT things FROM meta WHERE k = 1")[0]?.things != null) throw new Error("this store is already copied (meta.things is set)");
  const before = readBefore(sql);

  migrate(sql, STEPS);
  completeFolded(sql);

  const out: Check[] = [];
  const became = before.became;

  // 5.2, first: nothing needing the person is lost.
  const after: Reason[] = [];
  for (const r of sql.exec<{ session_id: string; what: string }>("SELECT session_id, what FROM need WHERE state = 'open'")) after.push({ key: `${r.session_id} asks: ${r.what}`, show: `${r.session_id} asks` });
  for (const r of sql.exec<{ session_id: string; what: string; at_seq: number; owner: string }>("SELECT note.session_id, what, at_seq, session.owner FROM note JOIN session ON session.id = note.session_id")) {
    const read = sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", r.owner, r.session_id)[0]?.read_seq ?? 0;
    if (r.at_seq > read) after.push({ key: `${r.session_id} ready at ${r.at_seq}: ${r.what}`, show: `${r.session_id} ready at ${r.at_seq}` });
  }
  for (const p of sql.exec<{ id: string; kind: string; target: string }>("SELECT proposal.id, kind, target FROM proposal JOIN session ON session.id = proposal.target WHERE state = 'open'")) after.push({ key: `${p.target} proposes ${p.kind} ${p.id}`, show: `${p.target} proposes ${p.kind} ${p.id}` });
  after.push(...asks(sql));
  out.push(check("nothing needing the person is lost: (thread, reason) before = after", { before: before.needs.length, after: after.length }, diff(before.needs, after)));
  const stillOpen = new Set(sql.exec<{ id: string }>("SELECT id FROM proposal WHERE state = 'open'").map((r) => r.id));
  out.push(check("the proposals the step settles are the wraps and those on what became no thread", { settled: before.settled.length }, before.settled.filter((id) => stillOpen.has(id)).map((id) => `still open: ${id}`)));

  // 5.2, the counts.
  const count = (name: string, counts: Record<string, number>, want: number, got: number) => out.push(check(name, { ...counts, want, got }, want === got ? [] : [`want ${want}, got ${got}`]));
  count("tracks = threads with was_track", { tracks: before.tracks, becameNoThread: before.tracks - became.size, standIns: before.standIns }, became.size, n(sql, "SELECT COUNT(*) AS n FROM session WHERE was_track IS NOT NULL"));
  count("no two threads were the same track", {}, became.size, n(sql, "SELECT COUNT(DISTINCT was_track) AS n FROM session"));
  count("attention marks = needs", {}, before.attention, n(sql, "SELECT COUNT(*) AS n FROM need"));
  count("unseen ready marks = notes", {}, before.unseenReady, n(sql, "SELECT COUNT(*) AS n FROM note"));
  count("sessions before = threads after + turnless start sessions - stand-ins", { sessionsBefore: before.sessions, turnlessStarts: before.turnlessStarts, standIns: before.standIns }, before.sessions - before.turnlessStarts + before.standIns, n(sql, "SELECT COUNT(*) AS n FROM session WHERE role IS NULL"));

  // The tree: every parent is a thread, none is above itself.
  const parent = new Map(sql.exec<{ id: string; parent_session: string | null }>("SELECT id, parent_session FROM session").map((r) => [r.id, r.parent_session]));
  const broken: string[] = [];
  let deepest = 0;
  for (const id of parent.keys()) {
    const seen = new Set([id]);
    for (let up = parent.get(id) ?? null; up !== null; up = parent.get(up) ?? null) {
      if (!parent.has(up)) broken.push(`${id}: parent ${up} is no thread`);
      if (seen.has(up)) {
        broken.push(`${id} is above itself`);
        break;
      }
      seen.add(up);
    }
    deepest = Math.max(deepest, seen.size);
  }
  out.push(check("every thread's parent is a thread, and none is its own ancestor", { threads: parent.size, deepest, deeperThan3: [...parent.keys()].filter((id) => depth(parent, id) > 3).length }, broken));

  // The stand (rule 20): each track's is its thread's.
  const stands = [...became.values()].filter((t) => t.stand !== null);
  const stand = new Map(sql.exec<{ was_track: string; stand: string | null; stand_at: number | null }>("SELECT was_track, stand, stand_at FROM session WHERE was_track IS NOT NULL").map((r) => [r.was_track, r]));
  out.push(
    check(
      "every track's stand is on its thread, and no other thread has one",
      { stands: stands.length, carried: n(sql, "SELECT COUNT(*) AS n FROM session WHERE stand IS NOT NULL") },
      [
        ...[...became.values()].filter((t) => (stand.get(t.id)?.stand ?? null) !== t.stand || (t.stand !== null && stand.get(t.id)?.stand_at !== t.stand_at)).map((t) => t.id),
        ...sql.exec<{ id: string }>("SELECT id FROM session WHERE stand IS NOT NULL AND was_track IS NULL").map((r) => r.id),
      ],
    ),
  );

  // 5.2, third: the old list and the new side by side, as a client that reads tracks is sent them.
  const rows = sql.exec<{ id: string; version: number; audience: string }>("SELECT id, version, audience FROM session WHERE role IS NULL").map((r) => ({ kind: "session", ...r }));
  const projected = project(sql, rows, new Set(["place", "track"])).rows as { kind: string; id: string; [k: string]: unknown }[];
  const placeNow = new Map(projected.filter((r) => r.kind === "place").map((r) => [r.id, r.trackId as string | null]));
  const moved: string[] = [];
  let placed = 0;
  for (const [id, was] of before.places) {
    if (!placeNow.has(id)) continue; // a turnless start session: no thread
    placed += 1;
    const now = placeNow.get(id) ?? null;
    if (now !== was) moved.push(`${id}: in ${was ?? "no track"}, now in ${now ?? "no track"}`);
  }
  out.push(check("the list of before: every placed thread is listed in the track it was in", { places: before.places.size, compared: placed, inATrack: [...before.places.values()].filter((v) => v !== null).length }, moved));
  const tracksNow = new Map(projected.filter((r) => r.kind === "track").map((r) => [r.id, r]));
  const tracksDiffer: string[] = [];
  let reopened = 0;
  for (const t of became.values()) {
    const now = tracksNow.get(t.id);
    if (!now) {
      tracksDiffer.push(`${t.id}: not listed`);
      continue;
    }
    // A track whose agent's session was gone has a stand-in by that session's id.
    if (now.agentSession !== t.agent_session) tracksDiffer.push(`${t.id}: agent ${String(now.agentSession)}, was ${t.agent_session}`);
    if ((now.stand ?? null) !== t.stand || now.keep !== (t.keep === 1) || now.position !== t.position) tracksDiffer.push(`${t.id}: stand, keep or position`);
    // Rule 3: a done track with an open thread is open again. Never the other way.
    if (t.done_at !== null && now.doneAt === null) reopened += 1;
    else if ((t.done_at === null) !== (now.doneAt === null)) tracksDiffer.push(`${t.id}: done`);
  }
  for (const id of tracksNow.keys()) if (!became.has(id)) tracksDiffer.push(`${id}: a track that was none`);
  out.push(check("the list of before: every track is listed, with its agent, stand, keep, position and done", { tracks: became.size, listed: tracksNow.size, reopenedByRule3: reopened }, tracksDiffer));
  // Not a failure (work 174 4.2): a top-level thread that was no track and has a thread under it shows as a track to a client of before.
  out.push(check("for the record: threads a client of before will list under a track made of their parent", { threads: n(sql, "SELECT COUNT(*) AS n FROM session c JOIN session p ON p.id = c.parent_session WHERE p.parent_session IS NULL AND p.was_track IS NULL AND c.role IS NULL") }, []));

  // The feed: every session row is past the version of before, and the floor is where the copy ended.
  const meta = sql.exec<{ version: number; floor: number; things: number | null }>("SELECT version, floor, things FROM meta WHERE k = 1")[0]!;
  const stale = n(sql, "SELECT COUNT(*) AS n FROM session WHERE version <= ?", before.version);
  out.push(
    check(
      "the feed: a cursor of before is reset, and every session row is sent again",
      { versionBefore: before.version, version: meta.version, floor: meta.floor, things: meta.things ?? -1, sessionRowsNotRestamped: stale },
      [...(meta.things === null || meta.things <= before.version ? ["meta.things is not past the version of before"] : []), ...(meta.floor !== meta.things ? ["the floor is not where the copy ended"] : []), ...(stale ? [`${stale} session rows not restamped`] : [])],
    ),
  );

  // What the build before reads is as it was: a rollback of the code reads the same tracks and places.
  const frozen = (table: string) => JSON.stringify(sql.exec(`SELECT * FROM ${table} ORDER BY 1, 2`));
  out.push(
    check("place, track and op rows are as they were", { places: before.places.size, tracks: before.tracks }, [
      ...(frozen("place") === before.frozen.place ? [] : ["place"]),
      ...(frozen("track") === before.frozen.track ? [] : ["track"]),
      ...(JSON.stringify(sql.exec("SELECT id, name, args, inverse, fields, session_id, track_id, undone_by, version FROM op ORDER BY id")) === before.frozen.op ? [] : ["op"]),
    ]),
  );

  // The step again changes nothing: it runs on every start of the Org.
  const once = everything(sql);
  migrate(sql, STEPS);
  completeFolded(sql);
  out.push(check("the step run again changes nothing", {}, everything(sql) === once ? [] : ["a second run changed the store"]));
  return out;
}

function depth(parent: Map<string, string | null>, id: string): number {
  let d = 1;
  const seen = new Set([id]);
  for (let up = parent.get(id) ?? null; up !== null && !seen.has(up); up = parent.get(up) ?? null) {
    seen.add(up);
    d += 1;
  }
  return d;
}

/** The checks as lines: `PASS` or `FAIL`, the name, the counts, then what differs. */
export function report(checks: Check[]): string {
  const lines: string[] = [];
  for (const c of checks) {
    lines.push(`${c.pass ? "PASS" : "FAIL"}  ${c.name}  ${Object.entries(c.counts).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    for (const d of c.differs) lines.push(`        ${d}`);
  }
  const failed = checks.filter((c) => !c.pass).length;
  lines.push(failed ? `${failed} of ${checks.length} checks FAILED` : `all ${checks.length} checks passed`);
  return lines.join("\n");
}
