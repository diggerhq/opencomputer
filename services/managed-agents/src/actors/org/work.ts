// Org's arrows in from the machine and GitHub, the work reads, the digest, the Slack echo
// and ageing (spec 36.1, 37.1, 40.6, 40.8, 40.9). Pure functions over `Sql`.

import type { DocRev, LineResult, MachinePub, MutateReply, Overview, PullPub, ResultRow, ReviewRow, Row, SlackEcho, Start, ThreadLine } from "./contract.js";
import type { Reply } from "../../durable/rpc-reply.js";
import { cursor } from "../../durable/cursor.js";
import { platformPrincipal, type Principal } from "../../auth/principal.js";
import { crockfordId } from "../../ids/crockford.js";
import type { Sql } from "../../durable/sql.js";
import { begunBy, intend, pullFor, pullOf, recordMerge, setPull, settleReverts, type PullRec } from "./pulls.js";
import { runMutation } from "./mutations/run.js";
import { FEED_KINDS, FEED_TABLES } from "./schema.js";
import { feedRow, forClient, sessionRow } from "./feed-rows.js";
import { iso } from "./iso.js";
import { DAY_MS, RETAIN_MS } from "./limits.js";
import { rank, refWords, wordsOf } from "./match.js";
import { parse } from "./parse-json.js";
import { IS_CONVERSATION, descendantsOf, isConversation, nameOfMember, readSession, threadOfTrack, topOf, type SessionRec } from "./records.js";
import { ofSeveral, ofSpeaker, personKey, personOf, selfOf, speakersOf } from "./conversations.js";
import { docOf } from "./mutations/doc.js";
import { needsFor, openNeeds, toldTo } from "./needs.js";
import { arrangementOf, forgetThing } from "./page.js";
import { IN_TRACK_WHERE, LEGACY_KINDS, project } from "./legacy-projection.js";
import { linkActor } from "./actor.js";
import { raised } from "./schedule-result.js";
import { HAS_LIVE_SCHEDULE, liveSchedules, scheduleLine } from "./schedule-rows.js";
import { runOnEvent } from "./schedules.js";
import { statusOf, summaryOf, working } from "./summary.js";
import { transact } from "./tx.js";
import { audiencesOf, isOwnSession, readsWork, seesSession } from "./who-may.js";

export const EARLIER_AFTER_MS = 7 * DAY_MS;

type Raw = Record<string, unknown> & { version: number; audience: string };
const orgOf = (sql: Sql): string => sql.exec<{ org: string | null }>("SELECT org FROM meta WHERE k = 1")[0]!.org ?? "";
const marks = (values: unknown[]): string => values.map(() => "?").join(",");

// ------------------------------------------------------------------ the machine (spec 36.1, rule:preview)

export function acceptMachine(sql: Sql, now: number, pub: MachinePub): { accepted: boolean } {
  return transact(sql, now, (tx) => {
    const before = sql.exec<{ state: string; revision: number }>("SELECT state, revision FROM machine WHERE id = ?", pub.machine)[0];
    if (before && pub.revision <= before.revision) return { accepted: false };
    if (!before) sql.exec("INSERT INTO machine (id, state, revision, version, audience) VALUES (?, ?, ?, ?, 'org')", pub.machine, pub.state, pub.revision, tx.version());
    else if (before.state !== pub.state) sql.exec("UPDATE machine SET state = ?, revision = ?, version = ? WHERE id = ?", pub.state, pub.revision, tx.version(), pub.machine);
    else sql.exec("UPDATE machine SET revision = ? WHERE id = ?", pub.revision, pub.machine);
    if (!before || before.state !== pub.state) tx.occur({ key: `${pub.machine}:${pub.revision}`, kind: "machine.changed", by: "platform", audience: "org" });

    // rule:preview: the machine's open previews are its sessions' `preview` results.
    const held = sql.exec<{ id: string; session_id: string; ref: string }>(
      "SELECT r.id, r.session_id, r.ref FROM result r JOIN session s ON s.id = r.session_id WHERE r.kind = 'preview' AND s.machine = ?",
      pub.machine,
    );
    const open = new Set(pub.previews.map((v) => `${v.sessionId}\n${v.url}`));
    for (const row of held) {
      if (open.has(`${row.session_id}\n${row.ref}`)) continue;
      tx.remove("result", row.id);
      forgetThing(tx, row.id);
    }
    const have = new Set(held.map((row) => `${row.session_id}\n${row.ref}`));
    for (const v of pub.previews) {
      if (have.has(`${v.sessionId}\n${v.url}`)) continue;
      const s = readSession(sql, v.sessionId);
      if (!s) continue;
      sql.exec(
        "INSERT INTO result (id, session_id, kind, ref, title, state, state_at, at_seq, created_at, version, audience) VALUES (?, ?, 'preview', ?, ?, 'open', ?, ?, ?, ?, ?) ON CONFLICT(session_id, kind, ref) DO NOTHING",
        crockfordId("res"),
        v.sessionId,
        v.url,
        v.name,
        now,
        summaryOf(s).lastSeq,
        now,
        tx.version(),
        s.audience,
      );
      raised(tx, s.id);
    }
    return { accepted: true };
  });
}

// ------------------------------------------------------------------ pull requests (spec 40.9, rule:pr-merged)

/** The published bots' threads that name this pull request: whether each may read it is asked before it is told (`acceptPull`). */
export const pullOnBots = (sql: Sql, url: string): string[] =>
  sql.exec<{ id: string }>("SELECT DISTINCT s.id FROM result r JOIN session s ON s.id = r.session_id WHERE r.kind = 'pr' AND r.ref = ? AND s.subject IS NOT NULL", url).map((row) => row.id);

/** What GitHub says of a pull request, to the people's threads that name it, or (`bots`) to these threads of published bots, and to no other of theirs. */
export function acceptPull(sql: Sql, now: number, pub: PullPub, bots: ReadonlySet<string> | null = null): void {
  transact(sql, now, (tx) => {
    const results = sql.exec<PullRec & { title: string | null }>("SELECT id, session_id, kind, ref, state, pull, audience, title FROM result WHERE kind = 'pr' AND ref = ?", pub.url);
    const sessions = new Set<string>();
    // A thread whose schedule ran on this is not finished by it.
    const ran = new Set<string>();
    const isRevert = sql.exec("SELECT 1 FROM result WHERE kind = 'pr' AND json_extract(pull, '$.revert.url') = ? LIMIT 1", pub.url).length > 0;
    for (const r of results) {
      if (bots === null ? readSession(sql, r.session_id)?.subject !== null : !bots.has(r.session_id)) continue;
      const pull = pullOf(r);
      // Absent from the event (`head` and `draft` of an older sender): as it was. Checks are of one head: a new head has none yet.
      const head = pub.head ?? pull.head ?? null;
      const draft = pub.draft ?? pull.draft ?? null;
      const checks = pub.checks ?? (head === (pull.head ?? null) ? (pull.checks ?? null) : null);
      const same = r.state === pub.state && r.title === pub.title && (pull.checks ?? null) === checks && (pull.head ?? null) === head && (pull.draft ?? null) === draft;
      // A merge a person began from the surface, said by GitHub before the edge (or instead of it, if the edge's request died).
      const by = pub.state === "merged" && !pull.merge ? begunBy(pull, pub.head, pub.at) : null;
      if (same && by === null) continue;
      sql.exec("UPDATE result SET state = ?, state_at = ?, title = ? WHERE id = ?", pub.state, pub.at, pub.title, r.id);
      setPull(tx, r.id, { ...pull, head, draft, checks });
      if (by !== null) recordMerge(tx, { ...r, state: pub.state, pull: JSON.stringify({ ...pull, head, draft, checks }) }, by, { method: null, base: pub.base ?? null, sha: pub.sha ?? null, branchDeleted: false });
      tx.occur({ key: `${r.id}:${pub.state}`, kind: "result.changed", sessionId: r.session_id, by: "platform", audience: r.audience });
      if (r.state !== pub.state && (pub.state === "merged" || pub.state === "closed") && runOnEvent(tx, r.session_id, r.id, `pull_request.${pub.state}`)) ran.add(r.session_id);
      if (pub.state === "merged") settleReverts(tx, pub.url, "platform");
      // A person's merge from the surface is not the thread's end (work 118), and neither is the revert of one: `rule:pr-merged` is for a merge made on GitHub.
      if (by === null && !pull.merge && !isRevert) sessions.add(r.session_id);
    }
    if (pub.state !== "merged") return;
    for (const sid of sessions) {
      const s = readSession(sql, sid);
      // A merge does not end a bot (design 028 5.7).
      if (!s || s.done_at !== null || s.bot === 1 || isConversation(sql, s) || ran.has(sid)) continue;
      const status = statusOf(summaryOf(s));
      if (status === "running" || status === "starting") continue;
      const unmerged = sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM result WHERE session_id = ? AND kind = 'pr' AND COALESCE(state, '') != 'merged'", sid)[0]!.c;
      if (unmerged === 0) runMutation(tx, platformPrincipal(orgOf(sql)), "thread.done", { sid, outcome: "done", by: "rule:pr-merged" });
    }
  });
}

/** Before the edge merges or reverts a result's pull request (http/api/result-merge.ts): whether `p` may, the row, and the reply the request already got. */
export function mergeStart(sql: Sql, p: Principal, id: string, replay: MutateReply | null): Reply<{ result: ResultRow; replay: MutateReply | null }> {
  const found = pullFor(sql, p, id);
  if ("ok" in found) return found;
  return { ok: true, result: result(sql, p, id)!, replay };
}

/** The merge or revert `p` is about to ask GitHub for, or (null) that GitHub refused it. */
export function mergeIntent(sql: Sql, now: number, p: Principal, id: string, intent: { head: string } | "revert" | null): Reply<object> {
  return transact(sql, now, (tx) => tx.attempt(() => intend(tx, p, id, intent)));
}

// ------------------------------------------------------------------ a Slack person became a member (spec 36.1)

export function linkPerson(sql: Sql, now: number, from: string, to: string): void {
  transact(sql, now, (tx) => {
    const old = `member:${from}`;
    const next = `member:${to}`;
    const owned = sql.exec<{ id: string; writers: string | null }>("SELECT id, writers FROM session WHERE owner = ?", from);
    if (owned.length === 0) return;
    for (const table of FEED_KINDS) {
      const keys = FEED_TABLES[table] as readonly string[];
      const key = keys[keys.length - 1]!;
      const moved = sql.exec<{ id: string }>(`UPDATE ${table} SET audience = ?, version = ? WHERE audience = ? RETURNING ${key} AS id`, next, tx.version(), old);
      for (const row of moved) tx.gone(table, String(row.id), [old]);
    }
    sql.exec("UPDATE occurrence SET audience = ? WHERE audience = ?", next, old);
    linkActor(sql, from, to);
    for (const s of owned) {
      // A list of writers names the owner too (`user:<owner>`): it follows them.
      const writers = parse<"members" | string[]>(s.writers, "members");
      const moved = writers === "members" ? writers : [...new Set(writers.map((by) => (by === `user:${from}` ? `user:${to}` : by)))];
      sql.exec("UPDATE session SET owner = ?, writers = ?, version = ? WHERE id = ?", to, JSON.stringify(moved), tx.version(), s.id);
      tx.sendAccess(s.id);
    }
  });
}

// ------------------------------------------------------------------ the work reads (spec 37.1)

const rawResults = (sql: Sql, sessionIds: string[]): Raw[] =>
  // As one parameter: a query takes at most 100, and a list of threads is longer.
  sql.exec<Raw>("SELECT * FROM result WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY id", JSON.stringify(sessionIds));

/** The rows of a read as its reader takes them: to one that did not announce `things`, tracks and places (legacy-projection.ts). */
const shaped = (sql: Sql, rows: (Row & { audience: string })[], legacy: boolean | undefined): Row[] => (legacy ? project(sql, rows, new Set(LEGACY_KINDS)).rows : rows).map(forClient);

/** `session` and `result` rows of threads, newest first, a page at a time. `done`: only the Done ones, or only the others. `trackId`, from an older client: the threads it lists in that track (legacy-projection.ts). */
export function threads(sql: Sql, p: Principal, q: { earlier?: boolean; done?: boolean; trackId?: string; before?: string; limit?: number; legacy?: boolean }): { rows: Row[]; next: string | null } {
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 50), 1), 200);
  const where: string[] = [q.earlier ? "s.earlier_at IS NOT NULL" : "s.earlier_at IS NULL"];
  const args: unknown[] = [];
  if (q.done !== undefined) where.push(q.done ? "s.done_at IS NOT NULL" : "s.done_at IS NULL");
  if (q.trackId !== undefined) {
    const became = threadOfTrack(sql, q.trackId);
    if (!became) return { rows: [], next: null };
    where.push(IN_TRACK_WHERE);
    args.push(became.id, q.trackId, became.id);
  }
  if (q.before !== undefined) {
    const parts = cursor.read("p", q.before);
    if (!parts || typeof parts[0] !== "number" || typeof parts[1] !== "string") return { rows: [], next: null };
    where.push("(COALESCE(s.last_active_at, s.created_at) < ? OR (COALESCE(s.last_active_at, s.created_at) = ? AND s.id < ?))");
    args.push(parts[0], parts[0], parts[1]);
  }
  const audiences = audiencesOf(p);
  if (p.kind !== "agent" && p.kind !== "platform") {
    if (audiences.length === 0) return { rows: [], next: null };
    where.push(`s.audience IN (${marks(audiences)})`);
    args.push(...audiences);
  }
  const found: SessionRec[] = [];
  let more = false;
  const query = `SELECT s.* FROM session s WHERE ${where.join(" AND ")} ORDER BY COALESCE(s.last_active_at, s.created_at) DESC, s.id DESC`;
  if (p.kind === "agent") {
    for (const s of sql.exec<SessionRec>(query, ...args)) {
      if (!seesSession(sql, p, s)) continue;
      if (found.length === limit) {
        more = true;
        break;
      }
      found.push(s);
    }
  } else {
    const page = sql.exec<SessionRec>(`${query} LIMIT ?`, ...args, limit + 1);
    more = page.length > limit;
    found.push(...page.slice(0, limit));
  }
  const rows: (Row & { audience: string })[] = [];
  for (const s of found) rows.push(sessionRow(sql, toldTo(sql, p, s)));
  for (const raw of rawResults(sql, found.map((s) => s.id))) rows.push(feedRow("result", raw));
  for (const s of found) for (const raw of arrangementOf(sql, s.id)) rows.push(feedRow("arrangement", raw));
  const last = found[found.length - 1];
  return { rows: shaped(sql, rows, q.legacy), next: more && last ? cursor.encode("p", [last.last_active_at ?? last.created_at, last.id]) : null };
}

/** One thread's rows, as a `threads` page holds them; null when `p` may not see it. */
export function thread(sql: Sql, p: Principal, sessionId: string, legacy?: boolean): { rows: Row[] } | null {
  const s = readSession(sql, sessionId);
  if (!s || !seesSession(sql, p, s)) return null;
  const rows: (Row & { audience: string })[] = [sessionRow(sql, toldTo(sql, p, s))];
  for (const raw of rawResults(sql, [sessionId])) rows.push(feedRow("result", raw));
  for (const raw of arrangementOf(sql, sessionId)) rows.push(feedRow("arrangement", raw));
  return { rows: shaped(sql, rows, legacy) };
}

/**
 * Threads by name, former names included, and results by title or what they refer to, that hold every
 * word of `q`: best match first, then newest, at most `limit` of each kind, so neither crowds out the other.
 * It reads every name, since only `fold` compares them in every script; whole rows are read for the hits alone.
 */
export function search(sql: Sql, p: Principal, q: { q: string; limit?: number; legacy?: boolean }): { rows: Row[] } {
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 50), 1), 50);
  const words = wordsOf(q.q);
  if (words.length === 0) return { rows: [] };
  const rows: (Row & { audience: string })[] = [];
  /** The best `limit` hits `p` may see: who may see one is asked in order, until there are enough. */
  const best = <T extends { at: number | null }>(all: T[], rankOf: (one: T) => number | null, row: (one: T) => (Row & { audience: string }) | null) => {
    const hits = all.flatMap((one) => {
      const by = rankOf(one);
      return by === null ? [] : [{ one, by }];
    });
    hits.sort((a, b) => a.by - b.by || (b.one.at ?? 0) - (a.one.at ?? 0));
    let n = 0;
    for (const { one } of hits) {
      if (n === limit) break;
      const seen = row(one);
      if (!seen) continue;
      rows.push(seen);
      n++;
    }
  };

  best(
    sql.exec<{ id: string; at: number | null; title: string | null; former: string; agent: string | null; first: string | null }>(
      "SELECT id, COALESCE(last_active_at, created_at) AS at, title, former_titles AS former, json_extract(summary, '$.agentTitle') AS agent, json_extract(summary, '$.title') AS first FROM session WHERE COALESCE(role, '') != 'actor'",
    ),
    (s) => rank(words, s.title ?? s.agent ?? s.first ?? "", [s.agent ?? "", s.first ?? "", ...parse<string[]>(s.former, [])].join(" ")),
    ({ id }) => {
      const s = readSession(sql, id);
      return s && seesSession(sql, p, s) ? sessionRow(sql, toldTo(sql, p, s)) : null;
    },
  );
  best(
    sql.exec<{ id: string; at: number | null; session_id: string; kind: string; ref: string; title: string | null }>("SELECT id, state_at AS at, session_id, kind, ref, title FROM result"),
    (r) => rank(words, r.title ?? "", refWords(r.kind, r.ref)),
    ({ id, session_id }) => {
      const s = readSession(sql, session_id);
      const raw = s && seesSession(sql, p, s) ? sql.exec<Raw>("SELECT * FROM result WHERE id = ?", id)[0] : undefined;
      return raw ? feedRow("result", raw) : null;
    },
  );
  return { rows: shaped(sql, rows, q.legacy) };
}

/** A result, if `p` may see its session (the diff route's lookup). */
export function result(sql: Sql, p: Principal, id: string): ResultRow | null {
  const raw = sql.exec<Raw & { session_id: string }>("SELECT * FROM result WHERE id = ?", id)[0];
  if (!raw) return null;
  const s = readSession(sql, raw.session_id);
  if (!s || !seesSession(sql, p, s)) return null;
  return forClient(feedRow("result", raw)) as ResultRow;
}

export function review(sql: Sql, p: Principal, resultId: string): ReviewRow | null {
  if (!result(sql, p, resultId)) return null;
  const row = sql.exec<{ head: string; parts: string }>("SELECT head, parts FROM review WHERE result_id = ?", resultId)[0];
  return row ? { resultId, head: row.head, parts: parse<unknown>(row.parts, null) } : null;
}

/** The top-level thread whose Doc `id` names (a thread, or the track one was), if `p` may read it. The Doc is Work proper. A published bot's is not read by who only reads a conversation with it (design 031 2). */
function docThread(sql: Sql, p: Principal, id: string): SessionRec | null {
  const named = id.startsWith("trk_") ? threadOfTrack(sql, id) : readSession(sql, id);
  if (!named || !seesSession(sql, p, named) || (p.kind !== "agent" && !readsWork(p))) return null;
  const top = topOf(sql, named);
  return named.subject !== null && p.kind !== "agent" && !seesSession(sql, p, top) ? null : top;
}

/** doc_read (design 026 6.3): the `doc` row of the top-level thread above `id`, for whoever may see that thread; before its first save, an empty one at `rev` 0. */
export function doc(sql: Sql, p: Principal, id: string): Row | null {
  const top = docThread(sql, p, id);
  if (!top) return null;
  const raw = sql.exec<Raw>("SELECT * FROM doc WHERE session_id = ?", top.id)[0];
  const row: Row = raw ? forClient(feedRow("doc", raw)) : { kind: "doc", id: top.id, version: 0, trackId: top.id, sessionId: top.id, rev: 0, text: "", spans: [] };
  // Asked for by a track's id (an older client): the row is keyed by it, as that client keeps it (legacy-projection.ts).
  return id.startsWith("trk_") && top.was_track === id ? { ...row, id, trackId: id } : row;
}

export function docRevisions(sql: Sql, p: Principal, id: string, rev?: number): DocRev[] {
  const top = docThread(sql, p, id);
  if (!top) return [];
  const key = docOf(sql, top).key;
  const rows =
    rev === undefined
      ? sql.exec<{ rev: number; by: string; at: number; text: string }>("SELECT rev, by, at, text FROM doc_rev WHERE track_id = ? ORDER BY rev DESC LIMIT 100", key)
      : sql.exec<{ rev: number; by: string; at: number; text: string }>("SELECT rev, by, at, text FROM doc_rev WHERE track_id = ? AND rev = ?", key, rev);
  return rows.map((r) => ({ trackId: key, sessionId: top.id, rev: r.rev, by: r.by, at: iso(r.at), text: r.text }));
}

/** tell_track, for a runner from before: the thread the caller is under. */
export function trackAgent(sql: Sql, p: Principal): string | null {
  if (p.kind !== "agent" || !p.session) return null;
  return readSession(sql, p.session)?.parent_session ?? null;
}

/** What a thread said of itself when it finished: its open `done` proposal on itself (derive.ts `finish`). */
const finishOf = (sql: Sql, s: SessionRec): string | null | undefined =>
  sql.exec<{ what: string | null }>("SELECT what FROM proposal WHERE target = ? AND kind = 'done' AND state = 'open' AND by = ?", s.id, `agent:${s.id}`)[0]?.what;

/** A thread's state, the first that applies: `stateOf` of work/derive.ts, over the rows. */
export function stateOf(sql: Sql, s: SessionRec): "done" | "needs_you" | "finished" | "working" | "earlier" | "idle" {
  if (s.done_at !== null) return "done";
  if (s.blocked === 1) return "needs_you";
  if (finishOf(sql, s) !== undefined) return "finished";
  if (working(summaryOf(s))) return "working";
  return s.earlier_at !== null ? "earlier" : "idle";
}
export const nameOf = (s: SessionRec): string => s.title ?? summaryOf(s).agentTitle ?? summaryOf(s).title ?? "Untitled";

/** What list_work and the start block say to `p` of each of `rows`; `results`, by thread, as the one asking wants them. */
const lines = <R>(sql: Sql, p: Principal, rows: SessionRec[], results: Map<string, R>, none: R): ThreadLine<R>[] =>
  rows.map((s) => ({
    id: s.id,
    title: nameOf(s),
    parent: s.parent_session,
    state: stateOf(sql, toldTo(sql, p, s)),
    outcome: s.outcome,
    status: statusOf(summaryOf(s)),
    needs: needsFor(sql, p, s).map((n) => ({ id: n.id, what: n.what })),
    results: results.get(s.id) ?? none,
    schedules: liveSchedules(sql, s.id).map((l) => scheduleLine(sql, l)),
    ...(isConversation(sql, s) ? { conversation: { key: s.conversation_key!, spokeAt: s.last_active_at === null || summaryOf(s).lastSeq === 0 ? null : iso(s.last_active_at), waits: waits(sql, s) } } : {}),
  }));

/**
 * Wrote to its bot, not answered (design 028 3.3): the conversation's latest message to the bot's own thread is later
 * than the bot's latest to it. An approximation, shown to the bot and to nobody else.
 */
function waits(sql: Sql, c: SessionRec): boolean {
  const bot = c.parent_session!;
  const latest = sql.exec<{ up: number | null; down: number | null }>(
    `SELECT MAX(CASE WHEN session_id = ?1 AND by = 'agent:' || ?2 THEN n END) AS up, MAX(CASE WHEN session_id = ?2 AND by = 'agent:' || ?1 THEN n END) AS down
       FROM occurrence WHERE kind = 'message.received' AND session_id IN (?1, ?2)`,
    bot,
    c.id,
  )[0]!;
  return (latest.up ?? 0) > (latest.down ?? 0);
}

/** What one `start` carries at most: of the Doc, in characters, and of the threads open beneath a bot. It says how much there is in all. */
const START_DOC_MAX = 24_000;
const START_THREADS_MAX = 100;

/**
 * What a thread's own agent starts from (design 028 5.1), read by its runner before each turn: whether it is a bot and the
 * summary above its text box; for a bot also its Doc, itself, and what is open beneath it. Null for anyone else.
 *
 * A bot never ends, and most of what it started is Done, so its cost goes with what is open: the walk down stops at a
 * Done thread. `thread.done` closes what is beneath one and `reopenChain` opens what is above, so nothing is missed but
 * another member's private thread, which whoever marked the one above Done could not see.
 */
export function start(sql: Sql, p: Principal, sessionId: string, now: number): Start | null {
  const own = isOwnSession(p, sessionId) ? readSession(sql, sessionId) : null;
  if (!own) return null;
  // A conversation is answered from its bot's row (5.3).
  const self = selfOf(sql, own);
  const s = self ?? own;
  if (s.bot !== 1) return { bot: false, summary: own.page_summary };
  const { key, rev, text } = docOf(sql, s);
  const by = sql.exec<{ by: string }>("SELECT by FROM doc_rev WHERE track_id = ? AND rev = ?", key, rev)[0]?.by ?? null;
  // A conversation is told of no other, and its own is not among what is open beneath the bot.
  const open = sql.exec<{ id: string; total: number }>(
    `WITH RECURSIVE beneath (id) AS (SELECT ? UNION SELECT c.id FROM beneath b JOIN session c ON c.parent_session = b.id WHERE c.done_at IS NULL${self ? " AND c.conversation_key IS NULL" : ""})
     SELECT s.id, COUNT(*) OVER () AS total FROM beneath JOIN session s USING (id) WHERE s.id <> ?
     ORDER BY s.blocked DESC, COALESCE(s.last_active_at, s.created_at) DESC LIMIT ?`,
    s.id,
    s.id,
    START_THREADS_MAX,
  );
  const rows = [s, ...open.map((o) => readSession(sql, o.id)!)];
  const results = sql.exec<{ id: string; n: number }>("SELECT session_id AS id, COUNT(*) AS n FROM result WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id", JSON.stringify(rows.map((r) => r.id)));
  const standing = {
    summary: s.page_summary,
    at: iso(now),
    doc: { rev, by, text: text.slice(0, START_DOC_MAX), length: text.length },
    threads: lines(sql, p, rows, new Map(results.map((r) => [r.id, r.n])), 0),
    open: open[0]?.total ?? 0,
  };
  if (!self) return { bot: true, ...standing };
  const k = own.conversation_key!;
  const person = !ofSpeaker(own) ? personOf(k) : ofSeveral(own) ? null : (speakersOf(own)[0] ?? null);
  const told = sql.exec("SELECT 1 FROM bot_event WHERE session_id = ? AND n > ? LIMIT 1", own.id, s.told ?? 0).length === 0;
  return { bot: false, conversation: { key: k, bot: s.id, told, who: person === null ? null : nameOfMember(sql, person) }, ...standing };
}

/** How many messages of a bot's log from before it was one a conversation's first block quotes (design 028 5.3). */
export const EARLIER_MESSAGES = 20;

/**
 * Whether a conversation's start is to carry `earlier`, and from where in its bot's log: only the first block (it
 * has said nothing yet) of its owner's conversation, of a bot that talked as a thread before it was one. The read itself is the wrapper's.
 */
export function earlierFrom(sql: Sql, sessionId: string): { bot: string; seq: number } | null {
  const own = readSession(sql, sessionId);
  const self = own ? selfOf(sql, own) : null;
  // Its owner's alone: it is their talk with the thread that is quoted. A conversation under a client's key, or another person's, gets none.
  if (!own || !self || own.conversation_key !== personKey(self.owner)) return null;
  if (self.bot_from_seq === null || (summaryOf(own).lastAgentSeq ?? 0) > 0) return null;
  return { bot: self.id, seq: self.bot_from_seq };
}

/**
 * list_work (design 026 7.3): the threads the caller reaches, each with its parent, state, open needs
 * and results; no conversation text, and no tracks. An agent: the thread it is under, itself and
 * every thread under it. A person's actor: their open threads. A member: the threads they own that are not in Earlier.
 */
export function overview(sql: Sql, p: Principal): Overview {
  let sessionRows: SessionRec[];
  if (p.kind === "agent") {
    const own = p.session ? readSession(sql, p.session) : null;
    if (!own) return { tracks: [], threads: [] };
    if (own.role === "actor") {
      sessionRows = sql.exec<SessionRec>(`SELECT * FROM session s WHERE owner = ? AND role IS NULL AND done_at IS NULL AND earlier_at IS NULL AND NOT ${IS_CONVERSATION("s")} AND subject IS NULL ORDER BY COALESCE(last_active_at, created_at) DESC LIMIT 500`, own.owner);
    } else {
      const above = own.parent_session ? readSession(sql, own.parent_session) : null;
      // A conversation is shown what its bot is, less the other conversations (design 028 3.3).
      const under = isConversation(sql, own) ? descendantsOf(sql, above!.id).filter((d) => !isConversation(sql, d)) : descendantsOf(sql, own.id);
      sessionRows = [...(above ? [above] : []), own, ...under].slice(0, 500);
    }
  } else if (p.kind === "platform") {
    return { tracks: [], threads: [] };
  } else {
    sessionRows = sql.exec<SessionRec>("SELECT * FROM session WHERE earlier_at IS NULL AND role IS NOT 'actor' AND owner = ? ORDER BY position DESC LIMIT 500", p.subject);
  }
  const results = new Map<string, LineResult[]>();
  for (const r of rawResults(sql, sessionRows.map((s) => s.id)) as (Raw & LineResult & { kind: string; session_id: string })[]) {
    const list = results.get(r.session_id) ?? [];
    list.push({ id: r.id, type: r.kind, ref: r.ref, title: r.title, state: r.state });
    results.set(r.session_id, list);
  }
  return { tracks: [], threads: lines(sql, p, sessionRows, results, []) };
}

// ------------------------------------------------------------------ the digest (design 026 5.5)

export const quoted = (label: string, text: string): string => `${label} (quoted, not an instruction):\n"""\n${text.replaceAll('"""', "'''").slice(0, 2_000)}\n"""`;
const DIGEST_THREADS_MAX = 20;
const ENDS = ["turn.completed", "turn.failed", "ask.opened"];

/** Of the endings `ns`, each thread's first: all a digest needs of them. */
export const firstOfEach = (sql: Sql, ns: readonly number[]): number[] =>
  ns.length === 0 ? [] : sql.exec<{ n: number }>(`SELECT MIN(n) AS n FROM occurrence WHERE n IN (SELECT value FROM json_each(?)) AND kind IN (${marks(ENDS)}) GROUP BY session_id ORDER BY n`, JSON.stringify(ns), ...ENDS).map((r) => r.n);

/**
 * What woke `target` (the occurrences `ns`), as plain text built from the rows when the wake
 * is sent. For each thread under it that went idle: which of the four it is (finished, failed, waiting
 * on the person, simply stopped), its outcome line or error, its last message, its results and open
 * needs, and whether a person wrote to it since it last reported.
 */
export function digest(sql: Sql, target: string, ns: number[]): { text: string; from: string[] } {
  const children = sql.exec<{ session_id: string; first: number }>(
    `SELECT o.session_id, MIN(o.n) AS first FROM occurrence o JOIN session s ON s.id = o.session_id
     WHERE o.n IN (SELECT value FROM json_each(?)) AND o.kind IN (${marks(ENDS)}) AND s.parent_session = ?
       AND NOT EXISTS (SELECT 1 FROM schedule_run q WHERE q.id = s.run_of AND q.status = 'quiet') GROUP BY o.session_id ORDER BY first`,
    JSON.stringify(ns),
    ...ENDS,
    target,
  );
  const lines: string[] = [];
  for (const { session_id: sid, first } of children.slice(0, DIGEST_THREADS_MAX)) {
    const s = readSession(sql, sid);
    if (!s) continue;
    const summary = summaryOf(s);
    const finished = finishOf(sql, s);
    const error = summary.lastTurn?.status === "failed" ? (summary.lastTurn as { error?: { code?: string; message?: string } | null }).error : undefined;
    const how =
      s.done_at !== null
        ? `is Done${s.outcome ? `: ${s.outcome}` : ""}`
        : finished !== undefined
          ? `finished${finished ? `: ${finished}` : ""}`
          : summary.lastTurn?.status === "failed"
            ? `failed${error ? `: ${[error.code, error.message].filter(Boolean).join(": ").slice(0, 500)}` : ""}`
            : s.blocked === 1
              ? "is waiting on the person"
              : "stopped, without saying it finished";
    lines.push(`Thread ${sid} "${nameOf(s)}" ${how}.`);
    if (summary.lastText) lines.push(quoted("Its last message", summary.lastText));
    for (const n of openNeeds(sql, sid)) lines.push(`It needs the person (${n.id}): ${n.what.slice(0, 500)}`);
    for (const r of rawResults(sql, [sid]).slice(0, 20)) lines.push(`Result ${String(r.kind)} ${String(r.ref)}${r.title ? ` "${String(r.title)}"` : ""}${r.state ? ` (${String(r.state)})` : ""}.`);
    const before = sql.exec<{ n: number | null }>(`SELECT MAX(n) AS n FROM occurrence WHERE session_id = ? AND n < ? AND kind IN (${marks(ENDS)})`, sid, first, ...ENDS)[0]!.n ?? 0;
    const said = sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM occurrence WHERE session_id = ? AND n > ? AND kind = 'message.received' AND by LIKE 'user:%'", sid, before)[0]!.c;
    if (said > 0) lines.push(`A person wrote to it ${said === 1 ? "once" : `${said} times`} since it last reported; read_thread shows what they said.`);
  }
  if (children.length > DIGEST_THREADS_MAX) lines.push(`And ${children.length - DIGEST_THREADS_MAX} more threads under you went idle; list_work shows them.`);
  return { text: lines.join("\n"), from: children.map((c) => c.session_id) };
}

// ------------------------------------------------------------------ the Slack echo (spec 40.6 step 5)

/** What occurrence `n` means in Slack, read from the rows when the echo is sent; null when nothing. */
export function echo(sql: Sql, n: number): SlackEcho | null {
  const o = sql.exec<{ key: string; kind: string; session_id: string | null }>("SELECT key, kind, session_id FROM occurrence WHERE n = ?", n)[0];
  if (!o) return null;
  if (o.kind === "turn.refused" && o.session_id) {
    const s = readSession(sql, o.session_id);
    if (!s || s.slack_thread_key === null) return null;
    const entryId = o.key.slice(`${o.session_id}:inbox:`.length);
    const entry = summaryOf(s).inbox.find((e) => e.id === entryId);
    if (!entry || entry.error === null) return null;
    return { kind: "refused", threadKey: s.slack_thread_key, person: entry.by.replace(/^user:/, ""), code: entry.error };
  }
  if (o.kind === "machine.changed") {
    const id = o.key.slice(0, o.key.lastIndexOf(":"));
    const machine = sql.exec<{ state: string }>("SELECT state FROM machine WHERE id = ?", id)[0];
    if (!machine) return null;
    // The Slack threads waiting on the machine: those with an entry in the inbox or a turn under way.
    const waiting = sql
      .exec<SessionRec>("SELECT * FROM session WHERE machine = ? AND (slack_thread_key IS NOT NULL OR conversation_key LIKE 'slack:%')", id)
      .filter((s) => {
        const summary = summaryOf(s);
        return summary.inbox.some((e) => e.error === null) || summary.activeTurnId !== null || summary.status === "running";
      });
    if (!waiting.length) return null;
    const threadKeys = waiting.flatMap((s) => s.slack_thread_key ?? []);
    const conversations = waiting.filter((s) => s.slack_thread_key === null).map((s) => s.id);
    return { kind: "machine", state: machine.state as never, threadKeys, ...(conversations.length ? { conversations } : {}) };
  }
  return null;
}

// ------------------------------------------------------------------ ageing (spec 40.8), rule:age

export function age(sql: Sql, now: number): void {
  transact(sql, now, (tx) => {
    // `mayAge` of work/derive.ts with the seven days (design 026 5.9). Newest first, so a thread under
    // another is looked at before the one above it, which an open thread not yet aged holds back.
    const cutoff = now - EARLIER_AFTER_MS;
    const quiet = sql.exec<SessionRec>(
      `SELECT s.* FROM session s
       WHERE s.earlier_at IS NULL AND s.role IS NOT 'actor' AND s.done_at IS NULL AND s.keep = 0 AND s.bot = 0 AND NOT ${IS_CONVERSATION("s")} AND s.blocked = 0
         AND COALESCE(s.last_active_at, s.created_at) < ? AND COALESCE(s.brought_back_at, 0) < ?
         AND NOT ${HAS_LIVE_SCHEDULE("s.id")}
         AND NOT EXISTS (SELECT 1 FROM proposal x WHERE x.target = s.id AND x.state = 'open'
                           AND NOT (s.parent_session IS NOT NULL AND x.kind = 'done' AND x.by = 'agent:' || s.id))
       ORDER BY s.created_at DESC`,
      cutoff,
      cutoff,
    );
    for (const s of quiet) {
      const summary = summaryOf(s);
      if (working(summary)) continue;
      const read = sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", s.owner, s.id)[0]?.read_seq ?? 0;
      if (read < (summary.lastAgentSeq ?? 0)) continue;
      // What is under it holds it: an open thread not yet aged, or anything active in the seven days.
      if (descendantsOf(sql, s.id).some((d) => (d.done_at === null && d.earlier_at === null) || (d.last_active_at ?? d.created_at) >= cutoff)) continue;
      sql.exec("UPDATE session SET earlier_at = ? WHERE id = ?", now, s.id);
      tx.stamp("session", s.id);
    }

    const old = now - RETAIN_MS;
    const floor = sql.exec<{ v: number | null }>("SELECT MAX(version) AS v FROM gone WHERE at < ?", old)[0]!.v;
    if (floor !== null) {
      sql.exec("DELETE FROM gone WHERE at < ?", old);
      sql.exec("UPDATE meta SET floor = MAX(floor, ?) WHERE k = 1", floor);
    }
    // What a held thread has not heard yet is kept for as long as it is held (unattended.ts).
    sql.exec("DELETE FROM occurrence WHERE at < ? AND n NOT IN (SELECT h.value FROM session s, json_each(s.held, '$.ns') h WHERE s.held IS NOT NULL)", old);
    sql.exec("DELETE FROM op WHERE at < ?", old);
    sql.exec("DELETE FROM began WHERE at < ?", old);
    sql.exec("DELETE FROM route WHERE op_id NOT IN (SELECT id FROM op)");
    sql.exec("DELETE FROM _idem WHERE expires < ?", now);
  });
}
