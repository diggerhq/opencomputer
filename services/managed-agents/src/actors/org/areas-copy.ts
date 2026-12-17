// The copy of step 6 (work 171, section 4.2): what a store holds as tracks, threads, proposals and a
// track's Doc, copied into `area`, `work`, `ask`, `seen`, `notes` and `notes_rev`, and the new columns
// of `session`, `result` and `op` filled. The comments name the rule of that section's table.
//
// It reads the old tables and writes only the new ones and the new columns. It is keyed on id, so
// run on its own output it writes nothing. It never throws on what a store holds: a step that throws
// stops the store from opening.
//
// It runs inside the step's transaction and takes only `Sql`. Each row it creates is stamped through
// `chunked` (feed.ts), so `meta.version` advances every `CHUNK_ROWS` of them (section 4.4), and the
// floor is raised to the last version, so every cursor from before is answered `reset`. The `Tx` it
// makes for that is used for its versions alone: it owes no publish and writes no `gone` row.
//
// Asks are as the rulings of 2026-12-17 left them: what was a thread's `attention` is a `provide`
// ask (the agent needs something from the person, in words); an open proposal whose acceptance an
// answer can apply is a `choose` ask with two options, the first recommended and carrying the
// `apply`; a proposal nothing can be applied for (rules 30, 31) is a `provide` ask answered in words.

import type { Sql } from "../../durable/sql.js";
import { crockfordId } from "../../ids/crockford.js";
import { chunked } from "./feed.js";
import { Tx } from "./tx.js";

/** A session without a place whose last activity is older than this is copied as lapsed work (rule 12). */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const LINE = 200;
const WHY = 300;

/** `ar_X` from `trk_X` (work 171, section 4.2, "Ids"). */
export const areaIdOf = (trackId: string): string => `ar_${trackId.startsWith("trk_") ? trackId.slice(4) : trackId}`;
/** `wk_X` from `cs_X` (design 025, section 8.2). */
export const workIdOf = (sessionId: string): string => `wk_${suffix(sessionId)}`;
/** The ask a proposal became: `ask_X` from `prp_X`. */
export const proposalAskId = (proposalId: string): string => `ask_${proposalId.startsWith("prp_") ? proposalId.slice(4) : proposalId}`;
/** The ask a thread's `attention` became (rules 20, 21). */
export const attentionAskId = (sessionId: string): string => `ask_${suffix(sessionId)}_attention`;
const suffix = (sessionId: string): string => (sessionId.startsWith("cs_") ? sessionId.slice(3) : sessionId);

const isPerson = (by: string | null): boolean => typeof by === "string" && by.startsWith("user:");
/** One line of at most `max` characters, or null when nothing is left. */
function line(text: unknown, max = LINE): string | null {
  if (typeof text !== "string") return null;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat === "" ? null : flat.slice(0, max);
}
function object(json: string | null): Record<string, unknown> {
  try {
    const value: unknown = json === null ? null : JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** What the copy reads of a session: its columns, and the facts of its summary, taken in SQL so no summary is loaded whole. */
export interface SessionFacts {
  id: string;
  owner: string;
  role: string | null;
  created_at: number;
  created_by: string;
  title: string | null;
  title_by: string | null;
  audience: string;
  last_active_at: number | null;
  work_id: string | null;
  parent: string | null;
  /** 1 when the summary is JSON. */
  valid: number;
  /** `object` when there is a last turn. */
  turn: string | null;
  active: string | null;
  queued: number | null;
  inbox: number | null;
  agent_seq: number | null;
}

/** The select list of `SessionFacts`, for a `session` aliased `s`. */
export const SESSION_FACTS = `s.id, s.owner, s.role, s.created_at, s.created_by, s.title, s.title_by, s.audience, s.last_active_at,
  s.work_id, s.parent_session AS parent, json_valid(s.summary) AS valid,
  CASE WHEN json_valid(s.summary) THEN json_type(s.summary, '$.lastTurn') END AS turn,
  CASE WHEN json_valid(s.summary) THEN json_extract(s.summary, '$.activeTurnId') END AS active,
  CASE WHEN json_valid(s.summary) THEN json_array_length(s.summary, '$.queued') END AS queued,
  CASE WHEN json_valid(s.summary) THEN json_array_length(s.summary, '$.inbox') END AS inbox,
  CASE WHEN json_valid(s.summary) THEN json_extract(s.summary, '$.lastAgentSeq') END AS agent_seq`;

/**
 * A `start` session nothing was ever said to (rule 11): no last turn, none active, nothing queued
 * or waiting. It is not copied; `areasCarry` removes it. A summary that cannot be read counts as a turn.
 */
export const turnless = (s: Pick<SessionFacts, "role" | "valid" | "turn" | "active" | "queued" | "inbox">): boolean =>
  s.role === "start" && s.valid === 1 && s.turn !== "object" && s.active === null && (s.queued ?? 0) === 0 && (s.inbox ?? 0) === 0;

interface Place {
  session_id: string;
  track_id: string | null;
  position: number;
  placed_by: string | null;
  parent_session: string | null;
  done_at: number | null;
  outcome: string | null;
  keep: number;
  earlier_at: number | null;
  ready_seq: number | null;
  ready_what: string | null;
  ready_result: string | null;
  attention: string | null;
}
interface Area {
  id: string;
  owner: string;
  session_id: string | null;
}
interface Work {
  id: string;
  area_id: string;
  session_id: string;
  audience: string;
}

/** What one run of the copy wrote. */
export interface Copied {
  /** Whether the store holds a session or a track: whether anything in it is from before the step. */
  held: boolean;
  areas: number;
  defaults: number;
  work: number;
  finished: number;
  helpers: number;
  asks: number;
  /** Open proposals no ask could be raised for (an area with no session to raise it; a target that is gone or done). */
  skipped: number;
  notes: number;
  seen: number;
  /** Feed rows created, over all the new tables and `pref`. */
  rows: number;
}

export function copyToAreas(sql: Sql, now: number): Copied {
  const out: Copied = { held: false, areas: 0, defaults: 0, work: 0, finished: 0, helpers: 0, asks: 0, skipped: 0, notes: 0, seen: 0, rows: 0 };
  out.held = (sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM session) + (SELECT COUNT(*) FROM track) AS n")[0]?.n ?? 0) > 0;
  if (!out.held) return out;

  // A version for each created row: a new one every CHUNK_ROWS of them (section 4.4). None when nothing is created.
  const version = chunked(new Tx(sql, now));
  const stamp = (): number => {
    out.rows += 1;
    return version();
  };
  const has = (query: string, ...params: unknown[]): boolean => sql.exec(query, ...params).length > 0;

  const sessions = new Map<string, SessionFacts>();
  for (const s of sql.exec<SessionFacts>(`SELECT ${SESSION_FACTS} FROM session s ORDER BY s.created_at, s.id`)) sessions.set(s.id, s);
  const places = new Map<string, Place>();
  for (const p of sql.exec<Place>(
    "SELECT session_id, track_id, position, placed_by, parent_session, done_at, outcome, keep, earlier_at, ready_seq, ready_what, ready_result, attention FROM place ORDER BY position, session_id",
  ))
    places.set(p.session_id, p);

  // ------------------------------------------------------------------ areas (rules 1 to 3, 35)

  const areas = new Map<string, Area>();
  for (const a of sql.exec<Area>("SELECT id, owner, session_id FROM area")) areas.set(a.id, a);
  const areaSessions = new Set<string>();
  for (const a of areas.values()) if (a.session_id !== null) areaSessions.add(a.session_id);
  /** The areas this run made from a track, with the track's `done_at`: they are archived last, when no open work is in them. */
  const made = new Map<string, number | null>();
  const ordered = new Map<string, string[]>();

  const tracks = sql.exec<{ id: string; owner: string; name: string | null; name_by: string | null; stand: string | null; stand_at: number | null; agent_session: string | null; done_at: number | null }>(
    "SELECT id, owner, name, name_by, stand, stand_at, agent_session, done_at FROM track ORDER BY position, id",
  );
  for (const t of tracks) {
    const id = areaIdOf(t.id);
    ordered.set(t.owner, [...(ordered.get(t.owner) ?? []), id]);
    if (areas.has(id)) continue;
    // The track's agent session becomes the area's session, when there is one and no area has it.
    const agent = t.agent_session !== null && sessions.has(t.agent_session) && !areaSessions.has(t.agent_session) ? t.agent_session : null;
    const held = line(t.stand);
    sql.exec(
      "INSERT INTO area (id, owner, name, name_by, held_to, held_by, session_id, is_default, archived_at, created_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)",
      id,
      t.owner,
      line(t.name) ?? "Untitled",
      t.name_by,
      held,
      // The agent's, so the agent may rewrite it.
      held === null || !t.agent_session ? null : `agent:${t.agent_session}`,
      agent,
      (agent === null ? null : sessions.get(agent)!.created_at) ?? t.stand_at ?? now,
      stamp(),
      `member:${t.owner}`,
    );
    areas.set(id, { id, owner: t.owner, session_id: agent });
    if (agent !== null) areaSessions.add(agent);
    made.set(id, t.done_at);
    out.areas += 1;

    // Rule 35: the Doc and its revisions, copied under the area's id.
    const doc = sql.exec<{ rev: number; text: string; spans: string }>("SELECT rev, text, spans FROM doc WHERE track_id = ?", t.id)[0];
    if (doc && !has("SELECT 1 FROM notes WHERE area_id = ?", id)) {
      sql.exec("INSERT INTO notes (area_id, rev, text, spans, version, audience) VALUES (?, ?, ?, ?, ?, ?)", id, doc.rev, doc.text, doc.spans, stamp(), `member:${t.owner}`);
      sql.exec("INSERT OR IGNORE INTO notes_rev (area_id, rev, by, at, text) SELECT ?, rev, by, at, text FROM doc_rev WHERE track_id = ? AND rev IS NOT NULL", id, t.id);
      out.notes += 1;
    }
  }
  // Rule 1: the person's order of tracks, as their `areaOrder`; only where they have none.
  for (const [owner, ids] of ordered) {
    if (!ids.some((id) => made.has(id)) || has("SELECT 1 FROM pref WHERE member = ? AND key = 'areaOrder'", owner)) continue;
    sql.exec("INSERT INTO pref (member, key, value, version, audience) VALUES (?, 'areaOrder', ?, ?, ?)", owner, JSON.stringify(ids), stamp(), `member:${owner}`);
  }

  // Rule 38, section 4.3: a person's default area, made the first time a rule places work in it. Only the row.
  const defaults = new Map<string, string>();
  const madeDefaults: string[] = [];
  for (const a of sql.exec<{ id: string; owner: string }>("SELECT id, owner FROM area WHERE is_default = 1")) defaults.set(a.owner, a.id);
  const defaultOf = (owner: string): string => {
    const have = defaults.get(owner);
    if (have !== undefined) return have;
    const id = crockfordId("ar");
    sql.exec("INSERT INTO area (id, owner, name, is_default, created_at, version, audience) VALUES (?, ?, 'General', 1, ?, ?, ?)", id, owner, now, stamp(), `member:${owner}`);
    areas.set(id, { id, owner, session_id: null });
    defaults.set(owner, id);
    madeDefaults.push(id);
    out.defaults += 1;
    return id;
  };

  // ------------------------------------------------------------------ which session is what (rules 5 to 12)

  const works = new Map<string, Work>();
  const workOfSession = new Map<string, Work>();
  for (const w of sql.exec<Work>("SELECT id, area_id, session_id, audience FROM work")) {
    works.set(w.id, w);
    workOfSession.set(w.session_id, w);
  }

  type Part = { kind: "area" } | { kind: "none" } | { kind: "work" } | { kind: "helper"; of: string };
  const parts = new Map<string, Part>();
  const partOf = (id: string, trail: Set<string>): Part => {
    const known = parts.get(id);
    if (known) return known;
    const s = sessions.get(id)!;
    let part: Part;
    if (areaSessions.has(id)) part = { kind: "area" };
    else if (workOfSession.has(id)) part = { kind: "work" };
    else if (s.work_id !== null && works.has(s.work_id)) part = { kind: "helper", of: works.get(s.work_id)!.session_id };
    else if (turnless(s)) part = { kind: "none" };
    else {
      part = { kind: "work" };
      const place = places.get(id);
      const parentId = place?.parent_session ?? null;
      const parent = parentId === null ? undefined : sessions.get(parentId);
      // Its own work: no place (12), no parent or a track's agent for one (5), a parent that is gone (9),
      // a person's placement elsewhere (7), a start session nothing was said to (8), or a loop of parents.
      const own =
        !place ||
        parentId === null ||
        !parent ||
        areaSessions.has(parentId) ||
        parent.role === "track" ||
        (isPerson(place.placed_by) && place.track_id !== (places.get(parentId)?.track_id ?? null)) ||
        turnless(parent) ||
        trail.has(parentId) ||
        parentId === id;
      if (!own) {
        const above = partOf(parentId!, new Set(trail).add(id));
        // Rule 6: a helper of its parent's work; a helper's child is a helper of the same work.
        if (above.kind === "work") part = { kind: "helper", of: parentId! };
        else if (above.kind === "helper") part = { kind: "helper", of: above.of };
      }
    }
    parts.set(id, part);
    return part;
  };
  for (const id of sessions.keys()) partOf(id, new Set());

  // ------------------------------------------------------------------ work (rules 4, 5, 10, 12, 13, 15, 17, 22, 23)

  const readSeq = (member: string, sessionId: string): number => sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", member, sessionId)[0]?.read_seq ?? 0;
  const unseenReady = (s: SessionFacts, place: Place | undefined): boolean => !!place && place.ready_seq !== null && place.ready_seq > readSeq(s.owner, s.id);
  const madeWork: Work[] = [];
  const last = new Map<string, number>();

  // Those with a place first, in the order they have; then those without, oldest first, each placed last.
  const own = [...sessions.values()].filter((s) => parts.get(s.id)!.kind === "work" && !workOfSession.has(s.id));
  const placed = own.filter((s) => places.has(s.id)).sort((a, b) => places.get(a.id)!.position - places.get(b.id)!.position);
  const unplaced = own.filter((s) => !places.has(s.id));
  for (const s of [...placed, ...unplaced]) {
    const id = workIdOf(s.id);
    if (works.has(id)) continue;
    const place = places.get(s.id);
    const trackArea = place?.track_id ? areas.get(areaIdOf(place.track_id)) : undefined;
    const areaId = trackArea?.id ?? defaultOf(s.owner);
    if (!last.has(areaId)) last.set(areaId, sql.exec<{ at: number | null }>("SELECT MAX(position) AS at FROM work WHERE area_id = ?", areaId)[0]?.at ?? 0);
    const position = place ? place.position : last.get(areaId)! + 1;
    last.set(areaId, Math.max(last.get(areaId)!, position));

    const done = place?.done_at ?? null;
    const attention = place ? line(place.attention, 500) !== null : false;
    const ready = done === null && unseenReady(s, place);
    // Rule 22: an unseen ready mark with no attention is finished work. Rule 23: with attention, the ask only, and what was ready is where it stands.
    const finished = ready && !attention;
    const result = finished && place!.ready_result !== null && has("SELECT 1 FROM result WHERE id = ?", place!.ready_result) ? place!.ready_result : null;
    const outcome = done === null ? null : line(place!.outcome);
    // Rule 17: under Earlier is lapsed. Rule 12: without a place, lapsed when nobody has touched it for a week. Finished or ended work does not lapse.
    const lapsed = done !== null || finished ? null : place ? place.earlier_at : (s.last_active_at ?? s.created_at) < now - STALE_MS ? now : null;
    sql.exec(
      `INSERT INTO work (id, area_id, placed_by, session_id, title, title_by, stands, state_at, finished_at, finish_line, finish_result,
         ended_at, ended_as, keep, lapsed_at, position, created_at, created_by, version, audience)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      areaId,
      // A person's placement, when it is in the area the person chose.
      place && trackArea && isPerson(place.placed_by) ? place.placed_by : null,
      s.id,
      s.title,
      s.title_by,
      ready && attention ? line(place!.ready_what) : null,
      ready ? now : null,
      finished ? now : null,
      // Rule 15: the outcome's text, unless it is the default.
      finished ? line(place!.ready_what) : outcome !== null && outcome !== "done" ? outcome : null,
      result,
      done,
      done === null ? null : "done",
      place?.keep === 1 ? 1 : 0,
      lapsed,
      position,
      s.created_at,
      s.created_by,
      stamp(),
      s.audience,
    );
    sql.exec("UPDATE session SET work_id = ? WHERE id = ? AND work_id IS NULL", id, s.id);
    const work = { id, area_id: areaId, session_id: s.id, audience: s.audience };
    works.set(id, work);
    workOfSession.set(s.id, work);
    madeWork.push(work);
    out.work += 1;
    if (finished) out.finished += 1;
  }

  // Rule 6: a helper names the session that started it, and its work.
  for (const s of sessions.values()) {
    const part = parts.get(s.id)!;
    if (part.kind !== "helper" || s.work_id !== null || s.parent !== null) continue;
    const work = workOfSession.get(part.of);
    const parent = places.get(s.id)?.parent_session ?? null;
    if (!work || parent === null) continue;
    sql.exec("UPDATE session SET parent_session = ?, work_id = ? WHERE id = ? AND parent_session IS NULL AND work_id IS NULL", parent, work.id, s.id);
    s.work_id = work.id;
    out.helpers += 1;
  }

  // Rules 2 to 4: a done track's area is archived when no open work is in it.
  for (const [id, doneAt] of made) {
    if (doneAt === null || has("SELECT 1 FROM work WHERE area_id = ? AND ended_at IS NULL", id)) continue;
    sql.exec("UPDATE area SET archived_at = ? WHERE id = ? AND archived_at IS NULL", doneAt, id);
  }

  // ------------------------------------------------------------------ asks (rules 20, 21, 23, 26 to 31)

  /** The work a session belongs to: its own, or the one it helps. */
  const workFor = (sessionId: string): Work | undefined => {
    const part = parts.get(sessionId);
    return part?.kind === "work" ? workOfSession.get(sessionId) : part?.kind === "helper" ? workOfSession.get(part.of) : undefined;
  };
  interface NewAsk {
    id: string;
    workId?: string;
    areaId?: string;
    sessionId: string;
    forMember: string;
    by: string;
    line: string;
    why: string;
    /** A `choose` ask: its first option, which is recommended and carries `apply`; the second is `leave`. Absent: a `provide` ask, answered in words. */
    yes?: { id: string; label: string; no: string; apply: { name: string; args: Record<string, unknown> } };
    audience: string;
  }
  const raise = (a: NewAsk): void => {
    if (has("SELECT 1 FROM ask WHERE id = ?", a.id)) return;
    const choose = a.yes !== undefined;
    const options = a.yes
      ? [
          { id: a.yes.id, label: a.yes.label, apply: a.yes.apply },
          { id: "leave", label: a.yes.no },
        ]
      : [];
    sql.exec(
      `INSERT INTO ask (id, work_id, area_id, session_id, for_member, by, source, kind, line, why, options, accepts, recommend, state, opened_at, version, audience)
       VALUES (?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      a.id,
      a.workId ?? null,
      a.workId === undefined ? (a.areaId ?? null) : null,
      a.sessionId,
      a.forMember,
      a.by,
      choose ? "choose" : "provide",
      a.line.slice(0, LINE),
      a.why.slice(0, WHY),
      JSON.stringify(options),
      choose ? null : "text",
      a.yes ? a.yes.id : null,
      now,
      stamp(),
      a.audience,
    );
    out.asks += 1;
  };
  const ownerOf = (areaId: string, fallback: string): string => areas.get(areaId)?.owner ?? fallback;

  // Rules 20, 21: a thread's `attention` is an open ask on its work, raised by that session. Not for a thread that is done.
  for (const place of places.values()) {
    const what = line(place.attention);
    const s = sessions.get(place.session_id);
    if (what === null || place.done_at !== null || !s) continue;
    const work = workFor(s.id);
    if (!work) continue;
    raise({
      id: attentionAskId(s.id),
      workId: work.id,
      sessionId: s.id,
      forMember: ownerOf(work.area_id, s.owner),
      by: `agent:${s.id}`,
      line: what,
      why: "Raised before the migration.",
      audience: work.audience,
    });
  }

  const FALLBACK: Record<string, string> = { done: "Mark this done.", move: "Move this.", wrap: "Give this its own area.", edit: "Change the notes." };
  const WHY_PROPOSED = "Proposed before the migration.";
  for (const p of sql.exec<{ id: string; kind: string; target: string; by: string; what: string | null; args: string | null }>(
    "SELECT id, kind, target, by, what, args FROM proposal WHERE state = 'open' ORDER BY id",
  )) {
    const id = proposalAskId(p.id);
    if (has("SELECT 1 FROM ask WHERE id = ?", id)) continue;
    const args = object(p.args);
    const what = line(p.what) ?? FALLBACK[p.kind] ?? "A proposal.";
    const proposer = p.by.startsWith("agent:") && sessions.has(p.by.slice(6)) ? p.by.slice(6) : null;
    const byOf = (sessionId: string): string => (p.by.startsWith("agent:") || p.by === "platform" ? p.by : `agent:${sessionId}`);

    // On a track, or on a track's agent session: an ask on the area.
    const onArea = areas.get(areaIdOf(p.target)) ?? (areaSessions.has(p.target) ? [...areas.values()].find((a) => a.session_id === p.target) : undefined);
    if (p.target.startsWith("trk_") || onArea) {
      // An area's ask names the session that raised it: the area's, else the proposer's.
      const sessionId = onArea?.session_id ?? proposer;
      if (!onArea || sessionId === null) {
        out.skipped += 1;
        continue;
      }
      const base = { id, areaId: onArea.id, sessionId, forMember: onArea.owner, by: byOf(sessionId), why: WHY_PROPOSED, audience: `member:${onArea.owner}` };
      const edit = p.target.startsWith("trk_") && p.kind === "edit" && Number.isInteger(args.baseRev) && typeof args.text === "string";
      // Rule 29: an edit of the Doc; saving it saves the notes.
      if (edit)
        raise({ ...base, line: what, yes: { id: "save", label: "Save", no: "Don't", apply: { name: "notes.save", args: { baseRev: args.baseRev, text: args.text, spans: Array.isArray(args.spans) ? args.spans : [] } } } });
      // Rule 30: `area.archive` is not something an answer applies; the person archives it, and answers in words.
      else if (p.target.startsWith("trk_") && p.kind === "done") raise({ ...base, line: `Proposed before the migration: archive this area. ${line(p.what) ?? ""}`.trim() });
      else raise({ ...base, line: what });
      continue;
    }

    const s = sessions.get(p.target);
    const place = places.get(p.target);
    const work = s ? workFor(s.id) : undefined;
    if (!s || !work || (place?.done_at ?? null) !== null) {
      out.skipped += 1;
      continue;
    }
    const base = { id, workId: work.id, sessionId: s.id, forMember: ownerOf(work.area_id, s.owner), by: byOf(s.id), why: WHY_PROPOSED, audience: work.audience, line: what };
    // Rule 31: a helper is not work, so nothing can be applied to it.
    if (work.session_id !== s.id) raise(base);
    // Rule 26.
    else if (p.kind === "done") raise({ ...base, yes: { id: "done", label: "Mark done", no: "Not yet", apply: { name: "work.end", args: { as: "done" } } } });
    // Rule 27; a track that is gone leaves nothing to apply.
    else if (p.kind === "move" && typeof args.trackId === "string" && areas.has(areaIdOf(args.trackId)))
      raise({ ...base, yes: { id: "move", label: "Move", no: "Not yet", apply: { name: "work.move", args: { areaId: areaIdOf(args.trackId) } } } });
    // Rule 28.
    else if (p.kind === "wrap")
      raise({ ...base, yes: { id: "wrap", label: "Make the area", no: "Not yet", apply: { name: "area.create", args: { ...(line(args.name) === null ? {} : { name: line(args.name) }), work: [work.id] } } } });
    else raise(base);
  }

  // ------------------------------------------------------------------ result, op (rules 34, 36)

  sql.exec("UPDATE result SET created_at = COALESCE((SELECT created_at FROM session WHERE id = result.session_id), state_at, ?) WHERE created_at IS NULL", now);
  sql.exec("UPDATE op SET work_id = (SELECT work_id FROM session WHERE id = op.session_id) WHERE work_id IS NULL AND session_id IS NOT NULL");
  sql.exec(
    `UPDATE op SET area_id = COALESCE(
       (SELECT id FROM area WHERE substr(op.track_id, 1, 4) = 'trk_' AND id = 'ar_' || substr(op.track_id, 5)),
       (SELECT area_id FROM work WHERE id = op.work_id),
       (SELECT id FROM area WHERE session_id = op.session_id))
     WHERE area_id IS NULL AND (track_id IS NOT NULL OR session_id IS NOT NULL)`,
  );

  // ------------------------------------------------------------------ seen (rule 37)

  const see = (member: string, subject: string): void => {
    if (has("SELECT 1 FROM seen WHERE member = ? AND subject = ?", member, subject)) return;
    sql.exec("INSERT INTO seen (member, subject, at, version, audience) VALUES (?, ?, ?, ?, ?)", member, subject, now, stamp(), `member:${member}`);
    out.seen += 1;
  };
  for (const id of [...made.keys(), ...madeDefaults]) see(areas.get(id)!.owner, id);
  for (const work of madeWork) {
    const s = sessions.get(work.session_id)!;
    const end = s.agent_seq ?? 0;
    // Its owner when they had read it to its end (no mark is 0), and anyone else whose mark reaches the end.
    if (readSeq(s.owner, s.id) >= end) see(s.owner, work.id);
    for (const r of sql.exec<{ member: string }>("SELECT member FROM read WHERE session_id = ? AND read_seq >= ? AND member IS NOT NULL", s.id, end)) see(r.member, work.id);
  }

  // Section 4.4: every cursor from before is below the floor, so each client takes a new snapshot.
  if (out.rows > 0) sql.exec("UPDATE meta SET floor = version WHERE k = 1");
  return out;
}
