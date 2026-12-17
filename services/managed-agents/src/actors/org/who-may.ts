// Who may see and change what (spec 19.2, 34.3).

import { byOf, type Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { readPlace, readSession, readTrack, trackOfAgent, type PlaceRec, type SessionRec, type TrackRec } from "./records.js";
import { isPerson, sharedWith } from "./audience.js";
import { parse } from "./parse-json.js";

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
export type AgentTie = "parent" | "track" | "thread";

/** The agents tied to a session, by session id: the one reading of the rows `reach` and `accessOf` share. An agent with two ties has the first of the order above. */
export function agentTies(sql: Sql, s: Pick<SessionRec, "id" | "role">): Map<string, AgentTie> {
  const ties = new Map<string, AgentTie>();
  const place = readPlace(sql, s.id);
  if (place?.parent_session) ties.set(place.parent_session, "parent");
  if (place?.track_id) {
    const track = readTrack(sql, place.track_id);
    if (track && !ties.has(track.agent_session)) ties.set(track.agent_session, "track");
  }
  if (s.role === "track") {
    const track = trackOfAgent(sql, s.id);
    if (track) for (const row of sql.exec<{ session_id: string }>("SELECT session_id FROM place WHERE track_id = ?", track.id)) if (!ties.has(row.session_id)) ties.set(row.session_id, "thread");
  }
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
    return p.session !== undefined && agentTies(sql, s).has(p.session) ? "write" : "nothing";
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
