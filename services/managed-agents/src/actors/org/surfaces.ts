// A session's surfaces (design 022 3.1, 3.4): a row per surface connected to it, beside the session's row.
// Read as the session object's `surfaces` (feed-rows.ts), so a change reaches the app on the feed as the
// session's row; pushed to the session's Computer, which sends the set on each `api` frame. A row is never
// removed (X20). The ids are derived (ids/surface-ids.ts), by the caller, before the transaction.

import type { Origin, SessionSurface } from "../../api-objects/objects.js";
import { appSurface, principalSurface, slackSurface, surfaceIdFor, type SurfaceSpec } from "../../ids/surface-ids.js";
import type { Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { iso } from "./iso.js";
import { parse } from "./parse-json.js";
import type { Tx } from "./tx.js";

/** The table (schema.ts's step); `IF NOT EXISTS`, so `completeFolded` gives it to a store whose count skips the step. */
export function surfaceTable(sql: Sql): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS surface (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL,
    link TEXT NOT NULL, since INTEGER NOT NULL)`);
  sql.exec("CREATE INDEX IF NOT EXISTS surface_session ON surface (session_id, since)");
}

/** A session's set, oldest first. */
export function surfacesOf(sql: Sql, sessionId: string): SessionSurface[] {
  return sql
    .exec<{ id: string; kind: string; link: string; since: number }>("SELECT id, kind, link, since FROM surface WHERE session_id = ? ORDER BY since, rowid", sessionId)
    .map((r) => ({ id: r.id, kind: r.kind, link: parse<SessionSurface["link"]>(r.link, { slack: null, client: null }), since: iso(r.since) }));
}

/** Insert the rows not there yet, connected at `since`. Whether one was: the caller stamps and pushes. */
function insert(sql: Sql, sessionId: string, rows: SurfaceSpec[], since: number): boolean {
  let added = false;
  for (const r of rows) {
    const done = sql.exec("INSERT INTO surface (id, session_id, kind, link, since) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id", r.id, sessionId, r.kind, JSON.stringify(r.link), since);
    if (done.length) added = true;
  }
  return added;
}

/**
 * Surfaces connected after the session was created (a Slack thread linked, a first message from an API key or
 * `opc`): idempotent by id. A new one stamps the session's row (the feed carries it) and owes the push to its Computer.
 */
export function connect(tx: Tx, sessionId: string, rows: SurfaceSpec[]): boolean {
  if (!insert(tx.sql, sessionId, rows, tx.now)) return false;
  tx.stamp("session", sessionId);
  tx.owe({ group: sessionId, key: `surfaces:host:${sessionId}`, call: "Computer.setSurfaces", body: { sessionId } });
  return true;
}

/** A new session's rows, in its creating transaction: its Computer reads them with the session at `start`. */
export function connectNew(tx: Tx, sessionId: string, rows: SurfaceSpec[]): void {
  insert(tx.sql, sessionId, rows, tx.now);
}

/**
 * The set a session is created with: its Slack thread, the creator's surface, and `app`, in that order.
 * An agent's thread starts with `app` alone; its Slack thread, when announced, is connected then.
 */
export async function newSurfaces(sessionId: string, p: Principal, slackThread: string | undefined): Promise<SurfaceSpec[]> {
  const rows = [slackThread ? await slackSurface(sessionId, slackThread) : null, await principalSurface(sessionId, p), await appSurface(sessionId)];
  return unique(rows);
}

/**
 * The set of a session created before surfaces were recorded, from what Org holds of it (3.1): its Slack thread,
 * its origin's `opc`, and `app`. An origin of `api` names a client, not the API key's id, so its row is made
 * when that key next writes.
 */
async function heldSurfaces(sessionId: string, origin: Origin, slackThread: string | null): Promise<SurfaceSpec[]> {
  const opc = origin.type === "opc" ? { id: await surfaceIdFor(sessionId, "opc"), kind: "opc", link: { slack: null, client: null } } : null;
  return unique([slackThread ? await slackSurface(sessionId, slackThread) : null, opc, await appSurface(sessionId)]);
}

const unique = (rows: (SurfaceSpec | null)[]): SurfaceSpec[] => {
  const seen = new Set<string>();
  return rows.filter((r): r is SurfaceSpec => r !== null && !seen.has(r.id) && !!seen.add(r.id));
};

/**
 * The rows of every session that has none (the `surfaceCarry` alarm, armed once by the step), each connected
 * at the session's creation. Not stamped: a client reading the session reads them, and a feed of every session
 * at once is not sent. Each machine is told to read Org again (`Computer.changed`), which gives its sessions' sets.
 */
export async function carry(sql: Sql, owe: (machine: string) => void): Promise<number> {
  const bare = sql.exec<{ id: string; origin: string; slack_thread_key: string | null; created_at: number; machine: string }>(
    "SELECT id, origin, slack_thread_key, created_at, machine FROM session WHERE NOT EXISTS (SELECT 1 FROM surface WHERE session_id = session.id)",
  );
  const sets = await Promise.all(bare.map(async (s) => ({ s, rows: await heldSurfaces(s.id, parse<Origin>(s.origin, { type: "api", client: null, slack: null }), s.slack_thread_key) })));
  sql.transaction(() => {
    for (const { s, rows } of sets) insert(sql, s.id, rows, s.created_at);
    for (const machine of new Set(bare.map((s) => s.machine))) owe(machine);
  });
  return bare.length;
}
