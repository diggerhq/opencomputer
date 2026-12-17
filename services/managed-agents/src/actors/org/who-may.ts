// Who may see and change what (spec 19.2, 34.3).

import { byOf, type Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { readPlace, readSession, readTrack, type PlaceRec, type SessionRec, type TrackRec } from "./records.js";
import { trackItRuns } from "./session-is.js";
import { isPerson, sharedWith } from "./audience.js";
import { parse } from "./parse-json.js";
import { helpersOfArea, standingOf, type AreaRec, type WorkRec } from "./area-records.js";

/**
 * Whether `p` reads Work proper: tracks, their places, the Doc, results, proposals, ops (spec 34.3).
 * A member always; a key only with `work:read`. Reading sessions is not Work: it needs only
 * `sessions:read`, which the route checks.
 */
export const readsWork = (p: Principal): boolean => p.kind !== "key" || p.scopes.includes("work:read");

/**
 * Whether `p` reads rows of this audience. A key reads as its member does (spec 34.3: "a key is as
 * today"): the sessions of its member's audiences; Work kinds and tracks it reads only by `readsWork`,
 * checked where they are read. An agent has no audience: it reads by `seesSession`.
 */
export function visible(p: Principal, audience: string): boolean {
  if (p.kind === "platform") return true;
  if (p.kind === "agent") return false;
  return p.audiences.includes(audience) || audience === `member:${p.subject}`;
}

/** The audiences `p` reads the feed and occurrences for: those `visible` admits. */
export function audiencesOf(p: Principal): string[] {
  if (p.kind === "agent" || p.kind === "platform") return [];
  const own = `member:${p.subject}`;
  return p.audiences.includes(own) ? p.audiences : [...p.audiences, own];
}

export const isMember = (p: Principal): boolean => p.kind === "member" || p.kind === "key";
export const ownsSession = (p: Principal, s: Pick<SessionRec, "owner">): boolean => isMember(p) && s.owner === p.subject;
export const ownsTrack = (p: Principal, t: Pick<TrackRec, "owner">): boolean => isMember(p) && t.owner === p.subject;
/** The agent holds the track role for this track. */
export const holdsTrack = (p: Principal, t: Pick<TrackRec, "agent_session"> | null): boolean => p.kind === "agent" && t !== null && t.agent_session === p.session;
export const isOwnSession = (p: Principal, sessionId: string): boolean => p.kind === "agent" && p.session === sessionId;

/**
 * 19.2's agent clause for `thread.rename` and `thread.place`: it holds the track role for the
 * thread's track, and the thread was placed there by a person or started by that agent.
 */
export function agentArranges(sql: Sql, p: Principal, place: PlaceRec | null): boolean {
  if (p.kind !== "agent" || !place || place.track_id === null) return false;
  if (!holdsTrack(p, readTrack(sql, place.track_id))) return false;
  return isPerson(place.placed_by) || place.parent_session === p.session;
}

/** What a principal may do to a session: nothing, see it, or write to it (send it a turn). */
export type Reach = "nothing" | "see" | "write";

/**
 * How another session's agent stands to a session, from the rows: the session that started it (`parent`),
 * its track's agent (`track`), or, for a track's agent, a thread of its track (`thread`).
 */
export type AgentTie = "parent" | "track" | "thread" | "reach" | "reads" | "tells";

/** The ties whose agent may send the session a turn, and those whose agent may read its log. */
export const tieWrites = (tie: AgentTie): boolean => tie !== "reads";
export const tieReads = (tie: AgentTie): boolean => tie !== "thread" && tie !== "tells";

/** What one session's agent may do to another session (design 025, section 8.9, "Reach"). */
export interface AgentMay {
  read: boolean;
  tell: boolean;
  stop: boolean;
}

/**
 * 025's reach, from the rows of areas and work. An area's session reads and stops every session of
 * its area and tells the session of any work in it, the helpers it started and the same owner's other
 * areas' sessions. A work's session reads and stops the sessions of its work, reads its area's
 * session, and tells the helpers it started and its area's session. A helper under work reads its
 * parent, the work's session and what it started, tells and stops only along those it started (and
 * tells its parent). A helper under an area's session reads the area's sessions and tells its parent.
 */
export function agentMay(sql: Sql, callerId: string, t: SessionRec): AgentMay {
  const none: AgentMay = { read: false, tell: false, stop: false };
  const c = readSession(sql, callerId);
  if (!c) return none;
  if (c.id === t.id) return { read: true, tell: false, stop: false };
  const cs = standingOf(sql, c);
  if (cs.part === "none") return none;
  const ts = standingOf(sql, t);
  const started = t.parent_session === c.id;
  const parent = c.parent_session === t.id;
  if (cs.part === "area") {
    const mine = ts.area?.id === cs.area.id;
    const sibling = ts.part === "area" && ts.area.id !== cs.area.id && ts.area.owner === cs.area.owner;
    return { read: mine, tell: (mine && ts.part === "work") || started || sibling, stop: mine };
  }
  if (cs.part === "work") {
    const same = ts.work?.id === cs.work.id;
    const areas = ts.part === "area" && ts.area.id === cs.work.area_id;
    return { read: same || areas, tell: started || areas, stop: same };
  }
  if (cs.work) return { read: parent || started || (ts.part === "work" && ts.work.id === cs.work.id), tell: started || parent, stop: started };
  return { read: parent || (cs.area !== null && ts.area?.id === cs.area.id), tell: parent, stop: false };
}

/** The sessions whose agents 025's reach may tie to a session: those around it in its work and its area. */
function around(sql: Sql, s: Pick<SessionRec, "id" | "work_id" | "parent_session">): Set<string> {
  const out = new Set<string>();
  if (s.parent_session) out.add(s.parent_session);
  for (const r of sql.exec<{ id: string }>("SELECT id FROM session WHERE parent_session = ?", s.id)) out.add(r.id);
  const st = standingOf(sql, s);
  if (st.part === "none") return out;
  if (st.work) {
    out.add(st.work.session_id);
    for (const r of sql.exec<{ id: string }>("SELECT id FROM session WHERE work_id = ?", st.work.id)) out.add(r.id);
  }
  if (st.area?.session_id) {
    out.add(st.area.session_id);
    for (const h of helpersOfArea(sql, st.area.session_id)) out.add(h.id);
  }
  if (st.part === "area") {
    // Its work's sessions tell it; the same owner's other areas' sessions tell it.
    for (const r of sql.exec<{ session_id: string }>("SELECT session_id FROM work WHERE area_id = ? AND ended_at IS NULL", st.area.id)) out.add(r.session_id);
    for (const r of sql.exec<{ session_id: string }>("SELECT session_id FROM area WHERE owner = ? AND session_id IS NOT NULL AND archived_at IS NULL", st.area.owner)) out.add(r.session_id);
  }
  out.delete(s.id);
  return out;
}

/** The agents tied to a session, by session id: the one reading of the rows `reach` and `accessOf` share. An agent with two ties has the first of the order above. */
export function agentTies(sql: Sql, s: SessionRec): Map<string, AgentTie> {
  const ties = placeTies(sql, s);
  // Areas and work (025, section 8.9): what `agentMay` gives each session around this one.
  for (const id of around(sql, s)) {
    if (ties.has(id)) continue;
    const may = agentMay(sql, id, s);
    if (may.read && may.tell) ties.set(id, "reach");
    else if (may.read) ties.set(id, "reads");
    else if (may.tell) ties.set(id, "tells");
  }
  return ties;
}

/** The ties of tracks and places. */
function placeTies(sql: Sql, s: Pick<SessionRec, "id" | "role">): Map<string, AgentTie> {
  const ties = new Map<string, AgentTie>();
  const place = readPlace(sql, s.id);
  if (place?.parent_session) ties.set(place.parent_session, "parent");
  if (place?.track_id) {
    const track = readTrack(sql, place.track_id);
    if (track && !ties.has(track.agent_session)) ties.set(track.agent_session, "track");
  }
  const runs = trackItRuns(sql, s);
  if (runs) for (const row of sql.exec<{ session_id: string }>("SELECT session_id FROM place WHERE track_id = ?", runs.id)) if (!ties.has(row.session_id)) ties.set(row.session_id, "thread");
  return ties;
}

/**
 * What `p` may do to a session (by id or stored row): the one rule every access check reads. `seesSession`
 * is its "not nothing"; `accessOf` lists the same ties for SessionLog and the machine; `reachWhere` is its SQL
 * for the list.
 *
 * The platform writes. A member, or a member's key (`sessions:read` is the route's), sees by audience or as a
 * person it is shared with, and writes when `writers` is every member or names them. An agent sees its own
 * session and writes to those it is tied to (`agentTies`): one it started, its track's threads, its track's agent.
 */
export function reach(sql: Sql, p: Principal, session: string | SessionRec): Reach {
  const s = typeof session === "string" ? readSession(sql, session) : session;
  if (!s) return "nothing";
  if (p.kind === "platform") return "write";
  if (p.kind === "agent") {
    if (p.session === s.id) return "see";
    if (p.session === undefined) return "nothing";
    if (placeTies(sql, s).has(p.session)) return "write";
    const may = agentMay(sql, p.session, s);
    return may.tell ? "write" : may.read ? "see" : "nothing";
  }
  const by = byOf(p);
  if (!visible(p, s.audience) && !sharedWith(s).includes(by)) return "nothing";
  const writers = parse<"members" | string[]>(s.writers, "members");
  return writers === "members" || writers.includes(by) ? "write" : "see";
}

/**
 * `reach` is not nothing, as a WHERE over `session` for the list (`listSessions`); null for the platform, which
 * reaches all. Two differences from `reach`, neither seen in the list: a track's agent, which a thread of its
 * track reaches, is never listed; and a person's rows are matched by `org` and owner, which is their audiences as the edge gives them.
 */
export function reachWhere(p: Principal): { sql: string; args: unknown[] } | null {
  if (p.kind === "platform") return null;
  if (p.kind === "agent") {
    const own = p.session ?? "";
    return { sql: "(id = ? OR id IN (SELECT session_id FROM place WHERE parent_session = ? OR track_id IN (SELECT id FROM track WHERE agent_session = ?)))", args: [own, own, own] };
  }
  return { sql: "(audience = 'org' OR owner = ? OR EXISTS (SELECT 1 FROM json_each(session.writers) WHERE value = ?))", args: [p.subject, byOf(p)] };
}

/**
 * Whether `p` may see a session at all; a mutation answers `not_found` when not (spec 39). `reach`'s answer,
 * for `getSession`, `patchSession`, the mutations and Org's work reads; SessionLog's `mayRead` is its copy over `Access`.
 */
export const seesSession = (sql: Sql, p: Principal, s: SessionRec): boolean => reach(sql, p, s) !== "nothing";

/** Whether `p` may see a track: Work proper, so a key needs `work:read` (`readsWork`). */
export function seesTrack(sql: Sql, p: Principal, t: TrackRec): boolean {
  if (p.kind !== "agent") return readsWork(p) && visible(p, t.audience);
  if (t.agent_session === p.session) return true;
  return p.session !== undefined && readPlace(sql, p.session)?.track_id === t.id;
}

// ------------------------------------------------------------------ areas and work (design 025, sections 8.4, 8.9)

/** The area is the member's own. The platform may do what its owner may. */
export const ownsArea = (p: Principal, a: Pick<AreaRec, "owner">): boolean => p.kind === "platform" || (isMember(p) && a.owner === p.subject);
/** The caller is the area's session. */
export const isAreaSession = (p: Principal, a: Pick<AreaRec, "session_id"> | null): boolean => p.kind === "agent" && a !== null && a.session_id !== null && a.session_id === p.session;
/** The caller is the work's own session. */
export const isWorkSession = (p: Principal, w: Pick<WorkRec, "session_id">): boolean => p.kind === "agent" && w.session_id === p.session;

/** A writer of a piece of work: a person who may send its session a turn (025's "a writer"), or the platform. */
export function writesWork(sql: Sql, p: Principal, w: Pick<WorkRec, "session_id">): boolean {
  if (p.kind === "platform") return true;
  return isMember(p) && reach(sql, p, w.session_id) === "write";
}

/** Whether `p` sees a piece of work: a person by its audience, an agent by its session. */
export function seesWork(sql: Sql, p: Principal, w: Pick<WorkRec, "session_id" | "audience">): boolean {
  if (p.kind === "platform") return true;
  if (p.kind === "agent") return reach(sql, p, w.session_id) !== "nothing";
  return readsWork(p) && (visible(p, w.audience) || reach(sql, p, w.session_id) !== "nothing");
}

/** Whether `p` sees an area: its owner, its own session, and a session of work or a helper in it. */
export function seesArea(sql: Sql, p: Principal, a: AreaRec): boolean {
  if (p.kind === "platform") return true;
  if (p.kind !== "agent") return readsWork(p) && a.owner === p.subject;
  if (p.session === undefined) return false;
  if (a.session_id === p.session) return true;
  const s = readSession(sql, p.session);
  return s !== null && standingOf(sql, s).area?.id === a.id;
}

/** The work an agent's session is of (its own, or the one it helps); null for an area's session and its helpers. */
export function workOfAgent(sql: Sql, p: Principal): WorkRec | null {
  if (p.kind !== "agent" || p.session === undefined) return null;
  const s = readSession(sql, p.session);
  return s ? standingOf(sql, s).work : null;
}

