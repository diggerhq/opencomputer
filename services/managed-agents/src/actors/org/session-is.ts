// What a session is (work 171, 3.1): the one answer every site in Org reads.
//
// Today it is read from `session.role`, and a track's agent from `track.agent_session`. Org's rules
// ask here and do not compare `role`: when a session's part is derived from what points at it, these
// bodies change and no call site does. (Creation takes the `role` asked for, and the analytics event
// reports it: session-analytics.ts.)

import type { Sql } from "../../durable/sql.js";
import { trackOfAgent, type SessionRec, type TrackRec } from "./records.js";

/** A track's agent, a start session (the composer's, before it is a thread of a track), or a thread. */
export type SessionIs = "track" | "start" | "thread";

/** What a session with this stored `role` is: for a session being created, which has no row yet. */
export const isOfRole = (role: SessionRec["role"]): SessionIs => role ?? "thread";

/** The stored `role` of what a session is (the feed row's `role`): null for a thread. */
export const roleOf = (is: SessionIs): SessionRec["role"] => (is === "thread" ? null : is);

/** What a session is. */
export function sessionIs(_sql: Sql, s: Pick<SessionRec, "role">): SessionIs {
  return isOfRole(s.role);
}

/** The track a session is the agent of; null when it is not a track's agent. */
export function trackItRuns(sql: Sql, s: Pick<SessionRec, "id" | "role">): TrackRec | null {
  return sessionIs(sql, s) === "track" ? trackOfAgent(sql, s.id) : null;
}

/** `sessionIs` is not a track's agent, as SQL over `session` (named `alias` in the query, when it names it). */
export const notTrackAgentSql = (alias?: string): string => `${alias ? `${alias}.` : ""}role IS NOT 'track'`;
