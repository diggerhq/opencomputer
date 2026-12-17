// The reads of areas and work (design 025, section 8.4, "Reads"): what the snapshot leaves out, in
// pages; one row by id with what hangs from it; the notes; and the overview a session's agent reads
// (`list_work`, the note at the start of a turn). Pure functions over `Sql`.
//
// Every read is filtered by reach: a person reads by audience (and Work kinds only with `work:read`,
// `readsWork`), an agent by what `agentMay` lets its session read. What a caller may not see is not
// there: a named area, work or session answers null, which the route sends as `not_found`.

import type { Principal } from "../../auth/principal.js";
import { cursor } from "../../durable/cursor.js";
import type { Sql } from "../../durable/sql.js";
import { helpersOfArea, readArea, readWork, sessionsOfWork, standingOf, type AreaRec, type AskRec, type WorkRec } from "./area-records.js";
import type { Row } from "./contract.js";
import { feedRow, forClient, sessionRow } from "./feed-rows.js";
import { iso, isoOrNull } from "./iso.js";
import { RECENT_MS, RETAIN_MS } from "./limits.js";
import { workState, type WorkState } from "./mutations/work-state.js";
import { parse } from "./parse-json.js";
import { readSession, type Raw, type SessionRec } from "./records.js";
import { statusOf, summaryOf, working } from "./summary.js";
import { audiencesOf, isMember, readsWork, seesArea, seesSession, seesWork, visible } from "./who-may.js";

export type Page = { rows: Row[]; next: string | null };
export const WORK_STATES: readonly WorkState[] = ["ended", "finished", "yours", "working", "asleep", "quiet", "resting"];

const marks = (values: unknown[]): string => values.map(() => "?").join(",");
const limitOf = (n: number | undefined, most = 200): number => Math.min(Math.max(Math.floor(n ?? 50), 1), most);
const row = (table: "area" | "work" | "ask" | "result" | "op" | "notes", raw: unknown): Row => forClient(feedRow(table, raw as Raw));

/** Whether Org's store has the tables of areas and work (schema step 6): a read of them before it answers nothing. */
export const hasAreas = (sql: Sql): boolean => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work'").length > 0;

/** Rows once each, in the order first given. */
class Rows {
  readonly rows: Row[] = [];
  private readonly held = new Set<string>();
  add(r: Row | null): void {
    if (!r || this.held.has(`${r.kind}:${r.id}`)) return;
    this.held.add(`${r.kind}:${r.id}`);
    this.rows.push(r);
  }
}

/** `before`, a page cursor of a time and an id, as SQL over the two columns; null when it is not one. */
function beforeOf(before: string | undefined, time: string, id: string): { sql: string; args: unknown[] } | null {
  if (before === undefined) return { sql: "1", args: [] };
  const parts = cursor.read("p", before);
  if (!parts || typeof parts[0] !== "number" || typeof parts[1] !== "string") return null;
  return { sql: `(${time} < ? OR (${time} = ? AND ${id} < ?))`, args: [parts[0], parts[0], parts[1]] };
}

/** A page of `query` (ordered newest first, no LIMIT) that keeps what `sees` admits: a person's is cut by SQL, an agent's by reading on. */
function pageOf<T>(sql: Sql, p: Principal, query: string, args: unknown[], limit: number, sees: (r: T) => boolean): { found: T[]; more: boolean } {
  const found: T[] = [];
  let more = false;
  // An agent's reach is not a WHERE: read until the page is full, past what it may not see.
  for (const r of sql.exec<T>(`${query} LIMIT ?`, ...args, p.kind === "agent" ? 5_000 : limit * 4 + 1)) {
    if (!sees(r)) continue;
    if (found.length === limit) {
      more = true;
      break;
    }
    found.push(r);
  }
  return { found, more };
}

// ------------------------------------------------------------------ areas

/** The owner whose areas an agent's session is among: its own session's. */
const ownerOf = (sql: Sql, p: Principal): string | null => (isMember(p) ? p.subject : p.kind === "agent" && p.session ? (readSession(sql, p.session)?.owner ?? null) : null);

/**
 * `GET /work/areas`: the caller's areas, each with its session's id or null. A person's own; an
 * area's session reads its owner's (it tells their sessions); any other session its own area.
 */
export function areas(sql: Sql, p: Principal): { rows: Row[] } {
  if (!hasAreas(sql) || !readsWork(p)) return { rows: [] };
  const owner = ownerOf(sql, p);
  if (owner === null) return { rows: [] };
  const all = sql.exec<AreaRec>("SELECT * FROM area WHERE owner = ? ORDER BY is_default DESC, created_at, id", owner);
  if (p.kind !== "agent") return { rows: all.map((a) => row("area", a)) };
  const own = readSession(sql, p.session!);
  const st = own ? standingOf(sql, own) : null;
  if (!st || st.area === null) return { rows: [] };
  return { rows: all.filter((a) => a.id === st.area!.id || (st.part === "area" && a.archived_at === null)).map((a) => row("area", a)) };
}

// ------------------------------------------------------------------ sessions

const ACTIVE = "COALESCE(s.last_active_at, s.created_at)";

/** A session's row with the work and area rows it names, and the session that started it when it is a helper. */
function withStanding(sql: Sql, p: Principal, out: Rows, s: SessionRec): void {
  out.add(forClient(sessionRow(sql, s)));
  const st = standingOf(sql, s);
  if (st.work && seesWork(sql, p, st.work)) out.add(row("work", st.work));
  if (st.area && (seesArea(sql, p, st.area) || visible(p, st.area.audience))) out.add(row("area", st.area));
  if (st.part === "helper" && st.parent) {
    const parent = readSession(sql, st.parent);
    if (parent && seesSession(sql, p, parent)) out.add(forClient(sessionRow(sql, parent)));
  }
}

/** The sessions of an area: its own, its helpers, the sessions of its work and theirs. As a WHERE over `s`. */
function inArea(sql: Sql, a: AreaRec): { sql: string; args: unknown[] } {
  const own = a.session_id ? [a.session_id, ...helpersOfArea(sql, a.session_id).map((h) => h.id)] : [];
  return {
    sql: `(s.id IN (SELECT session_id FROM work WHERE area_id = ?) OR s.work_id IN (SELECT id FROM work WHERE area_id = ?)${own.length ? ` OR s.id IN (${marks(own)})` : ""})`,
    args: [a.id, a.id, ...own],
  };
}

/** `GET /work/sessions?area=&work=&before=&limit=`: sessions newest first. Null: the area or work named is not there. */
export function sessions(sql: Sql, p: Principal, q: { area?: string; work?: string; before?: string; limit?: number }): Page | null {
  if (!hasAreas(sql)) return { rows: [], next: null };
  const limit = limitOf(q.limit);
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.work !== undefined) {
    const w = readWork(sql, q.work);
    if (!w || !seesWork(sql, p, w)) return null;
    where.push("(s.id = ? OR s.work_id = ?)");
    args.push(w.session_id, w.id);
  }
  if (q.area !== undefined) {
    const a = readArea(sql, q.area);
    if (!a || !seesArea(sql, p, a)) return null;
    const of = inArea(sql, a);
    where.push(of.sql);
    args.push(...of.args);
  }
  const before = beforeOf(q.before, ACTIVE, "s.id");
  if (!before) return { rows: [], next: null };
  where.push(before.sql);
  args.push(...before.args);
  const { found, more } = pageOf<SessionRec>(sql, p, `SELECT s.* FROM session s WHERE ${where.join(" AND ")} ORDER BY ${ACTIVE} DESC, s.id DESC`, args, limit, (s) => seesSession(sql, p, s));
  const out = new Rows();
  for (const s of found) withStanding(sql, p, out, s);
  const last = found[found.length - 1];
  return { rows: out.rows, next: more && last ? cursor.encode("p", [last.last_active_at ?? last.created_at, last.id]) : null };
}

/** `GET /work/sessions/{sid}`: one session's row with its work and area rows. Null when `p` may not see it. */
export function session(sql: Sql, p: Principal, sid: string): { rows: Row[] } | null {
  const s = readSession(sql, sid);
  if (!s || !seesSession(sql, p, s)) return null;
  const out = new Rows();
  if (hasAreas(sql)) withStanding(sql, p, out, s);
  else out.add(forClient(sessionRow(sql, s)));
  return { rows: out.rows };
}

// ------------------------------------------------------------------ work

/** `GET /work/items?area=&state=lapsed|ended&before=&limit=`: the work a snapshot left out, newest first, with its sessions' rows. */
export function items(sql: Sql, now: number, p: Principal, q: { area?: string; state?: "lapsed" | "ended"; before?: string; limit?: number }): Page | null {
  if (!hasAreas(sql) || !readsWork(p)) return { rows: [], next: null };
  const limit = limitOf(q.limit);
  const old = now - RECENT_MS;
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.state === "lapsed") where.push("w.lapsed_at IS NOT NULL");
  else if (q.state === "ended") {
    where.push("w.lapsed_at IS NULL AND w.ended_at IS NOT NULL AND w.ended_at <= ?");
    args.push(old);
  } else {
    where.push("(w.lapsed_at IS NOT NULL OR (w.ended_at IS NOT NULL AND w.ended_at <= ?))");
    args.push(old);
  }
  if (q.area !== undefined) {
    const a = readArea(sql, q.area);
    if (!a || !seesArea(sql, p, a)) return null;
    where.push("w.area_id = ?");
    args.push(a.id);
  }
  const at = "COALESCE(w.ended_at, w.lapsed_at, w.created_at)";
  const before = beforeOf(q.before, at, "w.id");
  if (!before) return { rows: [], next: null };
  where.push(before.sql);
  args.push(...before.args);
  const { found, more } = pageOf<WorkRec>(sql, p, `SELECT w.* FROM work w WHERE ${where.join(" AND ")} ORDER BY ${at} DESC, w.id DESC`, args, limit, (w) => seesWork(sql, p, w));
  const out = new Rows();
  for (const w of found) {
    out.add(row("work", w));
    const s = readSession(sql, w.session_id);
    if (s && seesSession(sql, p, s)) out.add(forClient(sessionRow(sql, s)));
  }
  const last = found[found.length - 1];
  return { rows: out.rows, next: more && last ? cursor.encode("p", [last.ended_at ?? last.lapsed_at ?? last.created_at, last.id]) : null };
}

/** Whether `p` reads an ask: the person it is for, whoever sees its work, the session that raised it. */
function seesAsk(sql: Sql, p: Principal, a: AskRec): boolean {
  if (p.kind === "platform") return true;
  if (p.kind === "agent") return p.session === a.session_id || seesSession(sql, p, readSession(sql, a.session_id) ?? ({ id: "" } as SessionRec));
  return visible(p, a.audience);
}

/** `GET /work/items/{workId}`: the work's row, its area's, its session's, its open asks and its results. */
export function item(sql: Sql, p: Principal, workId: string): { rows: Row[] } | null {
  if (!hasAreas(sql)) return null;
  const w = readWork(sql, workId);
  if (!w || !seesWork(sql, p, w)) return null;
  const out = new Rows();
  out.add(row("work", w));
  const a = readArea(sql, w.area_id);
  if (a && (seesArea(sql, p, a) || visible(p, a.audience))) out.add(row("area", a));
  const own = readSession(sql, w.session_id);
  if (own && seesSession(sql, p, own)) out.add(forClient(sessionRow(sql, own)));
  for (const ask of sql.exec<AskRec>("SELECT * FROM ask WHERE work_id = ? AND state = 'open' ORDER BY opened_at, id", w.id)) if (seesAsk(sql, p, ask)) out.add(row("ask", ask));
  const ids = sessionsOfWork(sql, w).map((s) => s.id);
  if (ids.length > 0) for (const r of sql.exec<Raw>(`SELECT * FROM result WHERE session_id IN (${marks(ids)}) ORDER BY id`, ...ids)) out.add(row("result", r));
  return { rows: out.rows };
}

/** `GET /work/results?area=&before=&limit=`: results newest first, of an area's sessions or of every session the caller sees. */
export function results(sql: Sql, p: Principal, q: { area?: string; before?: string; limit?: number }): Page | null {
  if (!hasAreas(sql) || !readsWork(p)) return { rows: [], next: null };
  const limit = limitOf(q.limit);
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.area !== undefined) {
    const a = readArea(sql, q.area);
    if (!a || !seesArea(sql, p, a)) return null;
    const of = inArea(sql, a);
    where.push(`r.session_id IN (SELECT s.id FROM session s WHERE ${of.sql})`);
    args.push(...of.args);
  }
  const at = "COALESCE(r.created_at, r.state_at, 0)";
  const before = beforeOf(q.before, at, "r.id");
  if (!before) return { rows: [], next: null };
  where.push(before.sql);
  args.push(...before.args);
  type Rec = Raw & { id: string; session_id: string; created_at: number | null; state_at: number | null };
  const { found, more } = pageOf<Rec>(sql, p, `SELECT r.* FROM result r WHERE ${where.join(" AND ")} ORDER BY ${at} DESC, r.id DESC`, args, limit, (r) => {
    const s = readSession(sql, r.session_id);
    return s !== null && seesSession(sql, p, s);
  });
  const last = found[found.length - 1];
  return { rows: found.map((r) => row("result", r)), next: more && last ? cursor.encode("p", [last.created_at ?? last.state_at ?? 0, last.id]) : null };
}

/** `GET /work/ops?session=&turn=`: the ops a turn caused, oldest first, while ops are kept (`RETAIN_MS`). */
export function ops(sql: Sql, now: number, p: Principal, q: { session: string; turn: string }): { rows: Row[] } {
  if (!hasAreas(sql) || !readsWork(p)) return { rows: [] };
  const from = readSession(sql, q.session);
  const audiences = audiencesOf(p);
  const rows: Row[] = [];
  type Rec = Raw & { session_id: string | null };
  for (const o of sql.exec<Rec>("SELECT * FROM op WHERE cause_session = ? AND cause_turn = ? AND at > ? ORDER BY at, id LIMIT 500", q.session, q.turn, now - RETAIN_MS)) {
    const of = o.session_id ? readSession(sql, o.session_id) : null;
    // A person by the op's audience; an agent the ops of its own turn, and those of sessions it sees.
    const sees = p.kind === "platform" || (p.kind === "agent" ? p.session === q.session || (of !== null && seesSession(sql, p, of)) || (from !== null && seesSession(sql, p, from)) : audiences.includes(o.audience));
    if (sees) rows.push(row("op", o));
  }
  return { rows };
}

// ------------------------------------------------------------------ notes

export type NotesRead = { areaId: string; rev: number; text: string; spans: unknown };
export type NotesRevision = { areaId: string; rev: number; by: string; at: string; text: string };

/** `GET /work/areas/{areaId}/notes`: an area's notes, for whoever sees the area (its session's feed is empty). */
export function notes(sql: Sql, p: Principal, areaId: string): NotesRead | null {
  if (!hasAreas(sql)) return null;
  const a = readArea(sql, areaId);
  if (!a || !seesArea(sql, p, a)) return null;
  const n = sql.exec<{ rev: number; text: string; spans: string }>("SELECT rev, text, spans FROM notes WHERE area_id = ?", areaId)[0];
  return { areaId, rev: n?.rev ?? 0, text: n?.text ?? "", spans: parse<unknown>(n?.spans ?? "[]", []) };
}

/** `GET /work/areas/{areaId}/notes/revisions`: the last hundred, newest first. Null: no such area. */
export function notesRevisions(sql: Sql, p: Principal, areaId: string): NotesRevision[] | null {
  if (!hasAreas(sql)) return null;
  const a = readArea(sql, areaId);
  if (!a || !seesArea(sql, p, a)) return null;
  return sql
    .exec<{ rev: number; by: string; at: number; text: string }>("SELECT rev, by, at, text FROM notes_rev WHERE area_id = ? ORDER BY rev DESC LIMIT 100", areaId)
    .map((r) => ({ areaId, rev: r.rev, by: r.by, at: iso(r.at), text: r.text }));
}

// ------------------------------------------------------------------ search

const like = (word: string): string => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The areas and work whose name, "held to" line, title, aim or standing contain every word of `q` (`GET /work/search`). */
export function searchAreas(sql: Sql, p: Principal, q: string, limit: number): Row[] {
  if (!hasAreas(sql) || !readsWork(p)) return [];
  const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
  if (words.length === 0) return [];
  const all = (text: string) => words.map(() => `${text} LIKE ? ESCAPE '\\'`).join(" AND ");
  const likes = words.map(like);
  const rows: Row[] = [];
  for (const a of sql.exec<AreaRec>(`SELECT * FROM area WHERE ${all("lower(name || ' ' || COALESCE(held_to, ''))")} ORDER BY created_at DESC LIMIT 200`, ...likes)) {
    if (rows.length >= limit) return rows;
    if (seesArea(sql, p, a)) rows.push(row("area", a));
  }
  const workText = "lower(COALESCE(title, '') || ' ' || COALESCE(aim, '') || ' ' || COALESCE(stands, '') || ' ' || COALESCE(finish_line, ''))";
  for (const w of sql.exec<WorkRec>(`SELECT * FROM work WHERE ${all(workText)} ORDER BY COALESCE(state_at, created_at) DESC LIMIT 500`, ...likes)) {
    if (rows.length >= limit) return rows;
    if (seesWork(sql, p, w)) rows.push(row("work", w));
  }
  return rows;
}

// ------------------------------------------------------------------ the overview (8.9, 8.10)

export interface OverviewHelper {
  id: string;
  title: string | null;
  status: string | null;
  lastWords: string | null;
}
export interface OverviewWork {
  id: string;
  title: string | null;
  sessionId: string;
  areaId: string;
  state: WorkState;
  aim: string | null;
  stands: string | null;
  next: string | null;
  hearNextAt: string | null;
  wait: unknown;
  finishedAt: string | null;
  finishLine: string | null;
  endedAt: string | null;
  endedAs: string | null;
  asks: { id: string; line: string }[];
  helperCount: number;
  helpers?: OverviewHelper[];
}
export interface OverviewArea {
  id: string;
  name: string;
  heldTo: string | null;
  sessionId: string | null;
}
/** What `list_work` returns and the note at the start of a turn is built from. No conversation text but a helper's last words. */
export interface AreasOverview {
  now: string;
  /** The owner's name; absent when no session of theirs has one. */
  person?: string;
  asksOpen: number;
  area?: OverviewArea;
  work: OverviewWork[];
  openWork: number;
  helpers: OverviewHelper[];
  areas: OverviewArea[];
  parent?: OverviewHelper;
  self?: OverviewHelper;
}

const WORDS_MAX = 600;
const nameOfSession = (s: SessionRec): string | null => s.title ?? summaryOf(s).agentTitle ?? summaryOf(s).title ?? null;
const helperOf = (s: SessionRec): OverviewHelper => {
  const summary = summaryOf(s);
  return { id: s.id, title: nameOfSession(s), status: s.closed_at !== null ? "closed" : statusOf(summary), lastWords: summary.lastText ? summary.lastText.slice(0, WORDS_MAX) : null };
};
const areaOf = (a: AreaRec): OverviewArea => ({ id: a.id, name: a.name, heldTo: a.held_to, sessionId: a.session_id });

/** The state a piece of work shows its person (section 8.3): the same function the client's rows call. */
export function stateOfWork(sql: Sql, now: number, w: WorkRec, reader: string | null): WorkState {
  const all = sessionsOfWork(sql, w);
  const mine = reader === null ? 0 : sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM ask WHERE work_id = ? AND state = 'open' AND for_member = ?", w.id, reader)[0]!.c;
  let harness = 0;
  let running = false;
  for (const s of all) {
    if (s.closed_at !== null) continue;
    const summary = summaryOf(s);
    harness += summary.asks.filter((a) => a.status === "open").length;
    running ||= working(summary) || (summary.subagents ?? []).some((x) => (x as { status?: string }).status === "running");
  }
  return workState({ endedAt: w.ended_at, finishedAt: w.finished_at, asksForMe: mine + harness, running, waiting: w.wait !== null, hearNextAt: w.hear_next_at, now });
}

function workOf(sql: Sql, now: number, w: WorkRec, reader: string | null, withHelpers: boolean): OverviewWork {
  const open = sql.exec<SessionRec>("SELECT * FROM session WHERE work_id = ? AND id != ? AND closed_at IS NULL ORDER BY created_at, id", w.id, w.session_id);
  return {
    id: w.id,
    title: w.title,
    sessionId: w.session_id,
    areaId: w.area_id,
    state: stateOfWork(sql, now, w, reader),
    aim: w.aim,
    stands: w.stands,
    next: w.next,
    hearNextAt: isoOrNull(w.hear_next_at),
    wait: parse<unknown>(w.wait, null),
    finishedAt: isoOrNull(w.finished_at),
    finishLine: w.finish_line,
    endedAt: isoOrNull(w.ended_at),
    endedAs: w.ended_as,
    asks: sql.exec<{ id: string; line: string }>("SELECT id, line FROM ask WHERE work_id = ? AND state = 'open' ORDER BY opened_at, id", w.id),
    helperCount: open.length,
    ...(withHelpers ? { helpers: open.map(helperOf) } : {}),
  };
}

/** One piece of work as the overview has it: what `work.report` answers, so a tool echoes the standing as it now is. */
export const overviewWork = (sql: Sql, now: number, w: WorkRec): OverviewWork => workOf(sql, now, w, readArea(sql, w.area_id)?.owner ?? null, true);

/**
 * `GET /work/overview?area=&state=&limit=`. An area's session: its area and its work in the order the
 * screen shows it, its helpers and its owner's other areas. A work's session and its helpers: that
 * work. A helper: its parent and itself. A person: their areas, and the work of the one named (of all
 * of them when none is). Null: the area named is not there.
 */
export function overview(sql: Sql, now: number, p: Principal, q: { area?: string; state?: WorkState; limit?: number } = {}): AreasOverview | null {
  const none: AreasOverview = { now: iso(now), asksOpen: 0, work: [], openWork: 0, helpers: [], areas: [] };
  if (!hasAreas(sql) || p.kind === "platform") return none;
  const owner = ownerOf(sql, p);
  if (owner === null) return none;
  const limit = limitOf(q.limit);
  const own = p.kind === "agent" ? readSession(sql, p.session!) : null;
  const st = own ? standingOf(sql, own) : null;
  if (p.kind === "agent" && (!st || st.part === "none")) return none;
  if (p.kind !== "agent" && !readsWork(p)) return none;

  let area: AreaRec | null = st?.area ?? null;
  if (q.area !== undefined) {
    const named = readArea(sql, q.area);
    // An area's session reads its owner's other areas' work as lines (it may tell their sessions); nobody else another's.
    if (!named || !(seesArea(sql, p, named) || (st?.part === "area" && named.owner === owner))) return null;
    area = named;
  }
  const person = sql.exec<{ n: string | null }>("SELECT owner_name AS n FROM session WHERE owner = ? AND owner_name IS NOT NULL ORDER BY created_at DESC LIMIT 1", owner)[0]?.n ?? null;
  const out: AreasOverview = {
    now: iso(now),
    ...(person ? { person } : {}),
    asksOpen: sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM ask WHERE state = 'open' AND for_member = ?", owner)[0]!.c,
    ...(area ? { area: areaOf(area) } : {}),
    work: [],
    openWork: 0,
    helpers: own ? sql.exec<SessionRec>("SELECT * FROM session WHERE parent_session = ? AND closed_at IS NULL ORDER BY created_at, id", own.id).map(helperOf) : [],
    areas: [],
  };

  // The work: one piece for a session of work, else the area's (a person with no area named: all of theirs).
  const single = q.area === undefined && st && st.work ? st.work : null;
  let listed: WorkRec[];
  if (single) listed = [single];
  else {
    const scope = area ? { sql: "area_id = ?", args: [area.id] as unknown[] } : { sql: "area_id IN (SELECT id FROM area WHERE owner = ? AND archived_at IS NULL)", args: [owner] as unknown[] };
    out.openWork = sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM work WHERE ${scope.sql} AND ended_at IS NULL AND lapsed_at IS NULL`, ...scope.args)[0]!.c;
    // Ended work only when asked for by state; lapsed work is read by `GET /work/items`.
    const ended = q.state === "ended" ? "ended_at IS NOT NULL" : "ended_at IS NULL AND lapsed_at IS NULL";
    listed = sql.exec<WorkRec>(`SELECT * FROM work WHERE ${scope.sql} AND ${ended} ORDER BY position, id LIMIT 1000`, ...scope.args);
  }
  for (const w of listed) {
    if (out.work.length === limit) break;
    if (p.kind !== "agent" && !seesWork(sql, p, w)) continue;
    const line = workOf(sql, now, w, owner, single !== null && (st!.part === "work" || q.state === undefined));
    if (q.state !== undefined && line.state !== q.state) continue;
    out.work.push(line);
  }
  if (single) out.openWork = single.ended_at === null && single.lapsed_at === null ? 1 : 0;

  if (p.kind !== "agent" || st?.part === "area") {
    out.areas = sql
      .exec<AreaRec>("SELECT * FROM area WHERE owner = ? AND archived_at IS NULL ORDER BY is_default DESC, created_at, id", owner)
      .filter((a) => p.kind !== "agent" || a.id !== st!.area!.id)
      .map(areaOf);
  }
  if (own && st?.part === "helper") {
    out.self = helperOf(own);
    const parent = st.parent ? readSession(sql, st.parent) : null;
    if (parent) out.parent = helperOf(parent);
  }
  return out;
}
