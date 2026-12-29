// The feed as a client from before threads had parents reads it (work 174 section 4 and section 6 risk 1).
//
// REMOVE THIS MODULE, and every use of it, 14 days after a desktop release that speaks the new shape
// (a client that announces `things`: `?things=1` on a read, `things: true` in its `hello`). Its uses
// are the `legacy` branches of feed.ts and work.ts, `FeedPush.legacy` and Live's choice between the
// two, the two hooks below (`nameTrack` in tx.ts, `trackLeft` in mutations/changes.ts and
// mutations/remove-session.ts), `track.create`, `track.set_stand` and `track.dissolve` in
// mutations/track.ts, and `session.stand` and `stand_at` with the step that carries them (schema.ts).
//
// A client that does not announce `things` reads the store as tracks and places:
// - every thread has a `place` row, made of its session's columns. `trackId` is the track it is in
//   (`trackOfThread`): the track of the thread it is directly under, as a track listed the threads
//   placed in it and nothing they started. A thread deeper than that is in no track, so such a client
//   lists it loose, with its `parentSession`, as it listed a thread started by a thread of a track;
//   but for one the copy found in that track (a thread of a track started under another thread of
//   it, work 174 5.1 rule 5), which stays in it while it is anywhere under that track's thread.
//   `attention` is the newest open need's text; `readySeq`, `readyWhat` and `readyResult` are the
//   newest note's.
// - a top-level thread with `was_track` is a `track` row whose agent is that thread, and its
//   `session` row says `role: "track"`. A track from before the copy keeps its id. A top-level thread
//   that gets a thread under it after the copy takes a track id made of its own (`nameTrack`), stored
//   in `was_track`, so every id such a client sends resolves through the one mapping (`threadOfTrack`).
// - a track's `doc`, its proposals and its ops are keyed by the track's id; a `move` proposal names
//   the track in `args.trackId`.
// - `need` and `note` rows are not sent: such a client has no such kinds.
// - `stand` and `standAt` are the thread's `stand` and `stand_at`, which only such a client reads:
//   the copy carried each track's, and `track.set_stand` writes them. No row of the new shape has them.
// - a Done track stays in the snapshot, as it was before; the count of Earlier leaves it out.

import type { Row } from "./contract.js";
import type { Sql } from "../../durable/sql.js";
import { isoOrNull } from "./iso.js";
import { parse } from "./parse-json.js";
import { readSession, topOf, type SessionRec } from "./records.js";
import { summaryOf } from "./summary.js";

type Out = Row & { audience: string };

/** The kinds such a client knows, in the order its feed sent them. */
export const LEGACY_KINDS = ["session", "place", "track", "result", "proposal", "doc", "read", "pref", "machine", "op"] as const;

/** Whether an older client sees this thread as a track: a top-level thread with a track's id. */
export const isTrack = (s: Pick<SessionRec, "parent_session" | "was_track">): boolean => s.parent_session === null && s.was_track !== null;

/** The snapshot's sessions for such a client: those not in Earlier, and every track (a Done track was in the snapshot). */
export const LEGACY_SESSION_WHERE = "(earlier_at IS NULL OR (parent_session IS NULL AND was_track IS NOT NULL))";

/** The tables to read for the kinds such a client asked for (all of them when it named none). */
export function legacyTables(asked: ReadonlySet<string>): string[] {
  const tables = new Set<string>();
  for (const kind of LEGACY_KINDS) {
    if (!asked.has(kind)) continue;
    if (kind === "place" || kind === "track") tables.add("session");
    else tables.add(kind);
    // A need or a note changes its thread's place.
    if (kind === "place") for (const t of ["need", "note"]) tables.add(t);
  }
  return [...tables];
}

/**
 * A top-level thread that has a thread under it is a track to an older client. One that was no track
 * before the copy takes an id made of its own, once. Its Doc and open proposals are stamped with it,
 * since such a client keys them by the track. Called by `Tx.thing`.
 */
export function nameTrack(sql: Sql, version: () => number, top: SessionRec): void {
  if (top.parent_session !== null || top.was_track !== null) return;
  if (sql.exec("SELECT 1 FROM session WHERE parent_session = ? LIMIT 1", top.id).length === 0) return;
  sql.exec("UPDATE session SET was_track = ?, version = ? WHERE id = ?", `trk_${top.id.replace(/^cs_/, "")}`, version(), top.id);
  sql.exec("UPDATE doc SET version = ? WHERE session_id = ?", version(), top.id);
  sql.exec("UPDATE proposal SET version = ? WHERE target = ? AND state = 'open'", version(), top.id);
}

/** A thread is no longer the track it was (dissolved, or removed): the `track` row leaves an older client's feed. */
export function trackLeft(sql: Sql, version: () => number, now: number, trackId: string, audience: string): void {
  sql.exec("INSERT OR REPLACE INTO gone (kind, id, audience, version, at) VALUES ('track', ?, ?, ?, ?)", trackId, audience, version(), now);
}

/**
 * The track an older client lists a thread in, or null for one it lists loose: the track of the thread it
 * is directly under; deeper, the track the copy found it in (the `place` row of before, which nothing
 * writes any more), while it is still under that track's thread.
 */
export function trackOfThread(sql: Sql, s: SessionRec): string | null {
  if (s.parent_session === null) return null;
  const parent = readSession(sql, s.parent_session);
  if (!parent) return null;
  if (isTrack(parent)) return parent.was_track;
  const was = sql.exec<{ track_id: string | null }>("SELECT track_id FROM place WHERE session_id = ?", s.id)[0]?.track_id ?? null;
  return was !== null && topOf(sql, parent).was_track === was ? was : null;
}

/** The SQL of `trackOfThread`'s threads for one track: `s` is the session; its arguments are the track's thread, the track's id and the track's thread again. */
export const IN_TRACK_WHERE = `(s.parent_session = ? OR (s.id IN (SELECT session_id FROM place WHERE track_id = ?) AND s.id IN (
  WITH RECURSIVE under(id) AS (SELECT id FROM session WHERE parent_session = ? UNION SELECT c.id FROM session c JOIN under ON c.parent_session = under.id) SELECT id FROM under)))`;

const nameOf = (s: SessionRec): string | null => {
  const summary = summaryOf(s);
  return s.title ?? summary.agentTitle ?? summary.title ?? null;
};

function placeRow(sql: Sql, s: SessionRec, version: number): Out {
  // One addressed to someone else, the person of a published bot's conversation, asks nothing of who reads this row.
  const need = sql.exec<{ what: string }>("SELECT what FROM need WHERE session_id = ? AND state = 'open' AND audience = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", s.id, s.audience)[0];
  const note = sql.exec<{ what: string; result_id: string | null; at_seq: number }>("SELECT what, result_id, at_seq FROM note WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", s.id)[0];
  return {
    kind: "place",
    id: s.id,
    version,
    audience: s.audience,
    sessionId: s.id,
    trackId: trackOfThread(sql, s),
    position: s.position,
    placedBy: s.placed_by ?? s.created_by,
    parentSession: s.parent_session,
    doneAt: isoOrNull(s.done_at),
    outcome: s.outcome,
    doneBy: s.done_by,
    keep: s.keep === 1,
    broughtBackAt: isoOrNull(s.brought_back_at),
    earlierAt: isoOrNull(s.earlier_at),
    readySeq: note?.at_seq ?? null,
    readyWhat: note?.what ?? null,
    readyResult: note?.result_id ?? null,
    attention: need?.what ?? null,
  };
}

function trackRow(s: SessionRec, version: number): Out {
  return {
    kind: "track",
    id: s.was_track!,
    version,
    audience: s.audience,
    owner: s.owner,
    name: nameOf(s),
    nameBy: s.title !== null ? s.title_by : null,
    formerNames: parse<string[]>(s.former_titles, []),
    stand: s.stand ?? null,
    standAt: isoOrNull(s.stand_at ?? null),
    agentSession: s.id,
    position: s.position,
    keep: s.keep === 1,
    doneAt: isoOrNull(s.done_at),
    outcome: s.outcome,
    createdBy: s.placed_by ?? s.created_by,
  };
}

/** The track's id when `id` is a thread an older client sees as a track. */
function trackOf(sql: Sql, id: unknown): string | null {
  const s = typeof id === "string" ? readSession(sql, id) : null;
  return s && isTrack(s) ? s.was_track : null;
}

/**
 * Today's rows as an older client reads them: of the kinds in `asked`. `gone`: the tracks a row here
 * shows to be no more (a thread that was a track and is now under another).
 */
export function project(sql: Sql, rows: readonly Out[], asked: ReadonlySet<string>): { rows: Out[]; gone: { kind: string; id: string; audience: string }[] } {
  const out: Out[] = [];
  const gone: { kind: string; id: string; audience: string }[] = [];
  const placed = new Map<string, Out>();
  const place = (s: SessionRec, version: number): void => {
    if (!asked.has("place")) return;
    const had = placed.get(s.id);
    if (had) {
      had.version = Math.max(had.version, version);
      return;
    }
    const row = placeRow(sql, s, version);
    placed.set(s.id, row);
    out.push(row);
  };
  for (const row of rows) {
    switch (row.kind) {
      case "session": {
        const s = readSession(sql, row.id);
        if (!s) break;
        const track = isTrack(s);
        if (asked.has("session")) out.push(track ? { ...row, role: "track" } : row);
        place(s, row.version);
        if (track && asked.has("track")) out.push(trackRow(s, row.version));
        if (!track && s.was_track !== null && asked.has("track")) gone.push({ kind: "track", id: s.was_track, audience: s.audience });
        break;
      }
      case "need":
      case "note": {
        const s = typeof row.sessionId === "string" ? readSession(sql, row.sessionId) : null;
        if (s) place(s, row.version);
        break;
      }
      case "doc": {
        // A Doc is a track's: that of a thread which is no track has nowhere to show.
        const track = trackOf(sql, row.sessionId);
        if (track !== null && asked.has("doc")) out.push({ ...row, id: track, trackId: track });
        break;
      }
      case "proposal": {
        if (!asked.has("proposal")) break;
        const args = row.args as Record<string, unknown> | null;
        const parent = row.type === "move" && typeof args?.parent === "string" ? readSession(sql, args.parent) : null;
        out.push({
          ...row,
          target: trackOf(sql, row.target) ?? row.target,
          ...(row.type === "move" && args ? { args: { ...args, trackId: parent ? topOf(sql, parent).was_track : null } } : {}),
        });
        break;
      }
      case "op": {
        if (!asked.has("op")) break;
        const args = row.args as Record<string, unknown> | null;
        if (row.name === "thread.place" && args) {
          // Before, a move named the track it went to (null: out of its track) and was the op of that
          // track, or of the one it left: an older client's "joined" and "taken out" lines read both.
          const before = (row.inverse as { rows?: Record<string, { parent_session?: unknown }> } | null)?.rows?.[`session:${String(args.sid)}`]?.parent_session;
          const to = trackOf(sql, args.parent);
          out.push({ ...row, args: { ...args, trackId: to }, trackId: to ?? trackOf(sql, before) });
        } else if (row.name === "track.create" && args && typeof args.sid === "string") {
          // Before, the op of a track made from a thread was that thread's.
          out.push({ ...row, sessionId: args.sid, trackId: trackOf(sql, row.sessionId) });
        } else out.push({ ...row, trackId: trackOf(sql, row.sessionId) });
        break;
      }
      default:
        if (asked.has(row.kind)) out.push(row);
    }
  }
  return { rows: out, gone };
}

/** The feed's `gone` entries as an older client reads them: a session's place goes with it. */
export function projectGone<G extends { kind: string; id: string }>(gone: readonly G[], asked: ReadonlySet<string>): G[] {
  const out: G[] = [];
  for (const g of gone) {
    if (g.kind === "need" || g.kind === "note" || g.kind === "doc") continue;
    if (asked.has(g.kind)) out.push(g);
    if (g.kind === "session" && asked.has("place")) out.push({ ...g, kind: "place" });
  }
  return out;
}

/** The snapshot's counts as such a client reads them: Earlier's threads but for the tracks, and those of each track. */
export function legacyCounts(sql: Sql, audiences: readonly string[]): { earlier: number; trackEarlier: Record<string, number> } {
  const trackEarlier: Record<string, number> = {};
  let earlier = 0;
  for (const s of sql.exec<SessionRec>(`SELECT * FROM session WHERE earlier_at IS NOT NULL AND audience IN (${audiences.map(() => "?").join(",")})`, ...audiences)) {
    if (isTrack(s)) continue;
    earlier += 1;
    if (s.parent_session === null) continue;
    const track = trackOfThread(sql, s);
    if (track !== null) trackEarlier[track] = (trackEarlier[track] ?? 0) + 1;
  }
  return { earlier, trackEarlier };
}
