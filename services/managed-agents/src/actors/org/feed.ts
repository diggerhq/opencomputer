// Org's feed, occurrence stream, mutation envelope and summary slot (spec 37.1, 37.3, 40.3, 40.4).
// Pure functions over `Sql`.

import { feedFor, occurred, refused } from "./bot-feed.js";
import { oweHandUp, selfHeard } from "./hand-up.js";
import { answersOne, type FeedFrame, type FeedPush, type MutateReply, type MutateRequest, type Occurrence, type Row, type SummaryPub } from "./contract.js";
import type { Summary } from "../session-log/contract.js";
import { cursor } from "../../durable/cursor.js";
import { platformPrincipal, type Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { idem } from "../../durable/idempotency.js";
import { runMutation } from "./mutations/run.js";
import { FEED_KINDS, FEED_TABLES, type FeedTable } from "./schema.js";
import { isPerson } from "./audience.js";
import { crockfordId } from "../../ids/crockford.js";
import { began, unanswered, waitedFor } from "./actor.js";
import { linksOwed } from "./links.js";
import { closeNeeds, dismissedNotice, replyNotice, takeDismissed } from "./needs.js";
import { forClient, rowOf } from "./feed-rows.js";
import { LEGACY_KINDS, LEGACY_SESSION_WHERE, legacyCounts, legacyTables, project, projectGone } from "./legacy-projection.js";
import { checkedIn } from "./check-in.js";
import { iso } from "./iso.js";
import { DAY_MS, FEED_ROWS_MAX, IDEM_TTL_MS, PUSH_BYTES_MAX } from "./limits.js";
import { chainOf, readSession } from "./records.js";
import { summaryOf } from "./summary.js";
import { QUIET_RULE, turnsOver, type TurnEnd } from "./schedule-result.js";
import { CORE_KINDS as CORE } from "../live/contract.js";
import { changesAt, transact, type PublishOwed, type Tx } from "./tx.js";
import { audiencesOf, readsWork } from "./who-may.js";

type Meta = { version: number; occ: number; floor: number; org: string | null };
export const metaOf = (sql: Sql): Meta => sql.exec<Meta>("SELECT version, occ, floor, org FROM meta WHERE k = 1")[0]!;

/** The kinds a key without `work:read` reads (`readsWork`): the session API's, of every audience it reads. */
const CORE_KINDS = CORE as FeedTable[];

// ------------------------------------------------------------------ the feed read (spec 37.1)

export type FeedRead = FeedFrame | { reset: true; cursor: null };

/** The WHERE of the rows a snapshot leaves out for a table: those of a thread in Earlier, and old ops. */
function snapshotWhere(table: FeedTable, now: number, legacy: boolean): { sql: string; args: unknown[] } {
  const earlier = "(SELECT id FROM session WHERE earlier_at IS NOT NULL)";
  switch (table) {
    case "session":
      return { sql: legacy ? LEGACY_SESSION_WHERE : "earlier_at IS NULL", args: [] };
    case "result":
    case "need":
    case "note":
    case "arrangement":
      return { sql: `session_id NOT IN ${earlier}`, args: [] };
    case "schedule":
      return { sql: `status != 'ended' AND session_id NOT IN ${earlier}`, args: [] };
    case "proposal":
      return { sql: `target NOT IN ${earlier}`, args: [] };
    case "op":
      // A message sent elsewhere that is not delivered yet is always there: its receipt is the only way to it.
      return { sql: `(((session_id IS NULL OR session_id NOT IN ${earlier}) AND at > ?) OR (name = 'route' AND json_extract(args, '$.state') IN ('asking', 'confirm')))`, args: [now - DAY_MS] };
    // `highlight` too: a thread in Earlier is opened by a query that reads its session and results alone, and what was marked in it must still show.
    default:
      return { sql: "1", args: [] };
  }
}

/**
 * `legacy`: the reader did not announce `things`, so it reads tracks and places (legacy-projection.ts);
 * its `kinds` are then the kinds of that shape.
 */
export function feed(sql: Sql, now: number, p: Principal, q: { after?: string; kinds?: string[]; legacy?: boolean }): FeedRead {
  return sql.transaction(() => {
    const meta = metaOf(sql);
    let after = 0;
    const snapshot = q.after === undefined;
    if (q.after !== undefined) {
      const parts = cursor.read("f", q.after);
      if (!parts || (parts[0] as number) < meta.floor || (parts[0] as number) > meta.version) return { reset: true, cursor: null };
      after = parts[0] as number;
    }
    const audiences = audiencesOf(p);
    const work = readsWork(p);
    const legacy = q.legacy === true;
    // What an older client asked for, of its own kinds; the tables read are those its rows are made of.
    const asked = new Set<string>(LEGACY_KINDS.filter((k) => (q.kinds === undefined || q.kinds.includes(k)) && (work || (CORE_KINDS as string[]).includes(k))));
    const kinds = legacy ? FEED_KINDS.filter((k) => legacyTables(asked).includes(k)) : FEED_KINDS.filter((k) => (q.kinds === undefined || q.kinds.includes(k)) && (work || CORE_KINDS.includes(k)));
    const marks = audiences.map(() => "?").join(",");
    const scoped = (table: FeedTable) => {
      const extra = snapshot ? snapshotWhere(table, now, legacy) : { sql: "1", args: [] };
      return { where: `version > ? AND audience IN (${marks}) AND ${extra.sql}`, args: [after, ...audiences, ...extra.args] };
    };

    // The version to stop at: the one holding the 2,000th row, whole (a version is never split).
    let to = meta.version;
    if (audiences.length > 0 && kinds.length > 0) {
      // Counted a table at a time: SQLite here allows few terms in a compound SELECT.
      const counts = new Map<number, number>();
      for (const table of kinds) {
        const s = scoped(table);
        for (const row of sql.exec<{ version: number; c: number }>(`SELECT version, COUNT(*) AS c FROM ${table} WHERE ${s.where} GROUP BY version ORDER BY version LIMIT ?`, ...s.args, FEED_ROWS_MAX)) {
          counts.set(row.version, (counts.get(row.version) ?? 0) + row.c);
        }
      }
      let total = 0;
      for (const version of [...counts.keys()].sort((x, y) => x - y)) {
        total += counts.get(version)!;
        if (total >= FEED_ROWS_MAX) {
          to = Math.min(to, version);
          break;
        }
      }
    }

    const read: (Row & { audience: string })[] = [];
    if (audiences.length > 0) {
      for (const table of kinds) {
        const s = scoped(table);
        const keys = (FEED_TABLES[table] as readonly string[]).join(", ");
        for (const raw of sql.exec<Record<string, unknown> & { version: number; audience: string }>(`SELECT * FROM ${table} WHERE ${s.where} AND version <= ? ORDER BY version, ${keys}`, ...s.args, to)) {
          read.push(rowOf(sql, table, raw));
        }
      }
    }
    const left =
      snapshot || audiences.length === 0
        ? []
        : sql.exec<{ kind: string; id: string }>(`SELECT kind, id FROM gone WHERE version > ? AND version <= ? AND audience IN (${marks}) ORDER BY version`, after, to, ...audiences);
    const projected = legacy ? project(sql, read, asked) : null;
    const rows: Row[] = (projected?.rows ?? read).map(forClient);
    const gone = projected
      ? [...projectGone(left, asked), ...(snapshot ? [] : projected.gone.map(({ kind, id }) => ({ kind, id })))]
      : left.filter((g) => kinds.includes(g.kind as FeedTable));

    const frame: FeedFrame = {
      protocol: 1,
      org: meta.org ?? p.org,
      subject: p.subject,
      from: snapshot ? null : cursor.encode("f", [after]),
      to: cursor.encode("f", [to]),
      more: to < meta.version,
      rows,
      gone,
      version: to,
    };

    // Earlier's count is of threads, Work proper. `trackEarlier` is of tracks, which are gone: always empty.
    if (snapshot && audiences.length > 0 && work && legacy) frame.counts = legacyCounts(sql, audiences);
    else if (snapshot && audiences.length > 0 && work) {
      const earlier = sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM session WHERE earlier_at IS NOT NULL AND audience IN (${marks})`, ...audiences)[0]!.c;
      const parentEarlier: Record<string, number> = {};
      for (const r of sql.exec<{ parent: string; c: number }>(
        `SELECT parent_session AS parent, COUNT(*) AS c FROM session WHERE earlier_at IS NOT NULL AND parent_session IS NOT NULL AND audience IN (${marks}) GROUP BY parent_session`,
        ...audiences,
      )) {
        parentEarlier[r.parent] = r.c;
      }
      // Of the top-level ones, those that are Done: the list shows them under Done, not Earlier.
      const doneEarlier = sql.exec<{ c: number }>(
        `SELECT COUNT(*) AS c FROM session WHERE earlier_at IS NOT NULL AND done_at IS NOT NULL AND parent_session IS NULL AND audience IN (${marks})`,
        ...audiences,
      )[0]!.c;
      frame.counts = { earlier, trackEarlier: {}, parentEarlier, doneEarlier };
    } else if (snapshot) frame.counts = { earlier: 0, trackEarlier: {}, parentEarlier: {}, doneEarlier: 0 };

    return frame;
  });
}

// ------------------------------------------------------------------ publishing (spec 40.4)

/** What to send Live for an owed publish: the range's rows when it is still the head and fits, else the head alone. */
export function publishFrame(sql: Sql, body: PublishOwed, whole: boolean): FeedPush | { head: string } {
  const head = metaOf(sql).version;
  if (!whole || body.to !== head) return { head: cursor.encode("f", [head]) };
  const changes = changesAt(sql, body.to);
  // The same range as a client from before threads had parents reads it; Live sends each socket its own.
  const old = project(sql, changes.rows, new Set(LEGACY_KINDS));
  const push: FeedPush = {
    from: cursor.encode("f", [body.from]),
    to: cursor.encode("f", [body.to]),
    rows: changes.rows,
    gone: changes.gone.filter((g) => g.kind !== "track"),
    legacy: { rows: old.rows, gone: [...projectGone(changes.gone, new Set(LEGACY_KINDS)), ...old.gone] },
    version: body.to,
  };
  return JSON.stringify(push).length > PUSH_BYTES_MAX ? { head: push.to } : push;
}

// ------------------------------------------------------------------ occurrences (spec 37.1, 40.6)

type OccRec = { n: number; key: string; kind: string; session_id: string | null; track_id: string | null; by: string | null; at: number; audience: string };

export function occurrences(sql: Sql, p: Principal, q: { after?: string; limit?: number }): { entries: Occurrence[]; to: string } | { reset: true; cursor: null } {
  let after = 0;
  if (q.after !== undefined) {
    const parts = cursor.read("o", q.after);
    if (!parts || (parts[0] as number) > metaOf(sql).occ) return { reset: true, cursor: null };
    after = parts[0] as number;
  }
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 100), 1), 1_000);
  let rows: OccRec[];
  if (p.kind === "platform") rows = sql.exec<OccRec>("SELECT * FROM occurrence WHERE n > ? ORDER BY n LIMIT ?", after, limit);
  else {
    const audiences = audiencesOf(p);
    if (audiences.length === 0) return { entries: [], to: cursor.encode("o", [after]) };
    // A key without `work:read` reads its sessions' occurrences only.
    const work = readsWork(p) ? "" : " AND (session_id IS NOT NULL OR audience = 'org')";
    rows = sql.exec<OccRec>(`SELECT * FROM occurrence WHERE n > ? AND audience IN (${audiences.map(() => "?").join(",")})${work} ORDER BY n LIMIT ?`, after, ...audiences, limit);
  }
  const entries = rows.map((r): Occurrence => ({ n: String(r.n), key: r.key, kind: r.kind, sessionId: r.session_id, trackId: null, by: r.by, at: iso(r.at) }));
  // A short page reached the head: the next read starts there, past entries of other audiences.
  const to = rows.length === limit ? rows[rows.length - 1]!.n : metaOf(sql).occ;
  return { entries, to: cursor.encode("o", [Math.max(to, after)]) };
}

// ------------------------------------------------------------------ mutate (spec 37.3)

type MutateError = Extract<MutateReply, { error: unknown }>["error"];

function apply(tx: Tx, p: Principal, m: MutateRequest): { protocol: 1; value?: unknown } | { error: MutateError } {
  // Where an agent's call is in its own log: every row the call writes on its session is anchored there.
  if (p.kind === "agent" && p.session && m.anchor) tx.anchor = { session: p.session, ...m.anchor };
  const out = runMutation(tx, p, m.name, m.args, { person: m.person, merge: m.merge, revert: m.revert, ask: m.ask, anchor: m.anchor });
  if (out.ok) return { protocol: 1, ...(out.value !== undefined ? { value: out.value } : {}) };
  const { ok: _ok, ...error } = out;
  return { error: error as MutateError };
}

/** The key of a mutation's `Idempotency-Key`: a member's is the person's, since signing in again changes the credential. */
export function idemKey(p: Principal, key: string): string | null {
  if (p.kind === "agent") return `tool:${p.session ?? p.subject}:${key}`;
  if (p.kind === "member") return `member:${p.subject}:${key}`;
  if (p.kind === "key") return `key:${p.credential.id}:${key}`;
  return null;
}

const replayed = (reply: MutateReply): MutateReply => ("error" in reply ? reply : { ...reply, replayed: true });

/** The reply a request with this `Idempotency-Key` and `hash` already got, if it got one: what `mutate` would answer without running anything. */
export function replayOf(sql: Sql, p: Principal, key: string, hash: string): MutateReply | null {
  const k = idemKey(p, key);
  const stored = k === null ? null : idem.get(sql, k, hash);
  return stored && "result" in stored ? replayed(stored.result as MutateReply) : null;
}

/** `hash`: the request's (name and args). With an `Idempotency-Key`, a retry gets the first reply, `version` included. */
export function mutate(sql: Sql, now: number, p: Principal, m: MutateRequest, hash: string): MutateReply {
  return transact(sql, now, (tx) => {
    const run = (): MutateReply => {
      const reply = apply(tx, p, m);
      if ("error" in reply) return reply;
      // `opId`: the operation it wrote, if it wrote one, so one `undo` takes back all of it (a Done's cascade too).
      return { ...reply, version: tx.changed ? tx.version() : metaOf(sql).version, ...(tx.lastOp === null ? {} : { opId: tx.lastOp }) };
    };
    const key = m.idem !== undefined ? idemKey(p, m.idem) : null;
    if (key === null) return run();
    const stored = idem.get(sql, key, hash);
    if (stored && "conflict" in stored) return { error: { code: "idempotency_conflict" } };
    if (stored) return replayed(stored.result as MutateReply);
    const reply = run();
    idem.put(sql, key, hash, reply, IDEM_TTL_MS);
    return reply;
  });
}

// ------------------------------------------------------------------ the summary slot (spec 40.3, 39)

const TURN_ENDS: ReadonlySet<string> = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);

/** Reopen a done thread, and the done threads above it, because a person replied (design 026 5.4, `rule:reply`). */
function reopen(tx: Tx, sessionId: string): void {
  runMutation(tx, platformPrincipal(metaOf(tx.sql).org ?? ""), "thread.reopen", { sid: sessionId, by: "rule:reply" });
}

export function acceptSummary(sql: Sql, now: number, pub: SummaryPub): { accepted: boolean; revision: number } {
  return transact(sql, now, (tx) => {
    const s = readSession(sql, pub.sessionId);
    // A session Org does not hold (deleted): answered as taken, so its log stops sending.
    if (!s) return { accepted: false, revision: pub.revision };
    if (pub.revision <= s.revision) return { accepted: false, revision: s.revision };
    const before = summaryOf(s);
    // What Org gave the session at its creation holds until the log says otherwise.
    const next: Summary = { ...pub.summary, agentTitle: pub.summary.agentTitle ?? before.agentTitle ?? null, settings: pub.summary.settings ?? before.settings, revision: pub.revision };
    const active = next.lastActiveAt ? Date.parse(next.lastActiveAt) : NaN;
    sql.exec("UPDATE session SET summary = ?, revision = ?, last_active_at = ? WHERE id = ?", JSON.stringify(next), pub.revision, Number.isFinite(active) ? active : (s.last_active_at ?? s.created_at), s.id);
    tx.stamp("session", s.id);

    waitedFor(tx, s.id, next);
    if (s.role === "actor") unanswered(tx, s.owner, next);
    // Before this the thread had run nothing: a message now is its first.
    const first = before.lastTurn === null && before.activeTurnId === null;
    let any = false;
    let reply = false;
    let person: string | null = null;
    // When they last wrote, and when they last wrote a message that is not one need's answer from its card.
    let saidAt = 0;
    let openAt: number | null = null;
    const ended: TurnEnd[] = [];
    // Design 028 3.4: what happens in or beneath a bot is written on its feed as well. Any other thread has none.
    const feed = feedFor(sql, s);
    let handUp: "quiet" | "now" | null = null;
    for (const o of pub.occurrences) {
      const asks = feed ? occurred(tx, feed, s, o) : null;
      if (asks !== null && handUp !== "now") handUp = asks;
      // A message taken back is an event of a bot's feed alone: no occurrence, so nothing else of a thread reads it.
      if (o.kind === "message.withdrawn") continue;
      const written = tx.occur({ key: `${s.id}:${o.epoch}:${o.seq}`, kind: o.kind, sessionId: s.id, by: o.by, audience: s.audience, at: o.at, cause: o.cause ?? null });
      any ||= written;
      if (written && o.turnId && TURN_ENDS.has(o.kind)) ended.push({ kind: o.kind, turnId: o.turnId, said: o.said !== 0, cause: o.cause });
      const said = written && o.kind === "message.received" && isPerson(o.by);
      reply ||= said;
      if (said && first && o.by === `user:${s.owner}`) began(tx, s, o);
      if (said) {
        person = o.by;
        saidAt = Math.max(saidAt, o.at);
        if (!answersOne(o.cause)) openAt = Math.max(openAt ?? 0, o.at);
      }
    }
    // A refused entry not seen before (spec 39): `turn.refused`, idempotent by its key.
    for (const entry of next.inbox ?? []) {
      if (entry.error === null) continue;
      if (tx.occur({ key: `${s.id}:inbox:${entry.id}`, kind: "turn.refused", sessionId: s.id, by: "platform", audience: s.audience })) ended.push({ kind: "turn.refused", turnId: entry.id });
      if (feed) refused(tx, feed, s, entry);
    }
    // A bot's own thread with a hand-up outstanding (design 028 4.2 step 3): its inbox says whether the entry still waits.
    selfHeard(tx, s, next.inbox ?? []);
    // Design 028 4.2 step 1: what a person said, or was told, in a conversation is owed to the bot's own thread.
    if (feed && handUp !== null) oweHandUp(tx, feed.bot.id, handUp === "now");
    if (reply) {
      // rule:reply (design 026 5.2): a person's message in the thread answers its every open need, and the
      // agent is told which, inside the turn that message started, so that it raises again what was not answered.
      // Only what was asked by the time the message was written: the log's word of a message can reach here
      // after a need the agent raised on reading it, and that need is not answered by what it answers.
      // A need's answer from its card closed that one already, and leaves the others.
      const closed = openAt === null ? [] : closeNeeds(tx, s.id, "answered", person ?? "rule:reply", { via: "reply" }, openAt);
      // The replies the agent suggested were to what came before this message.
      sql.exec("UPDATE session SET page_replies = NULL, page_replies_at = NULL WHERE id = ? AND page_replies_at <= ?", s.id, saidAt);
      // The same message says "not yet" to the thread's own finish: it is working again, and shows so
      // (026 is silent; before it, working showed over ready).
      for (const f of sql.exec<{ id: string }>("SELECT id FROM proposal WHERE target = ? AND kind = 'done' AND state = 'open' AND by = ?", s.id, `agent:${s.id}`)) {
        sql.exec("UPDATE proposal SET state = 'dismissed' WHERE id = ?", f.id);
        tx.stamp("proposal", f.id);
      }
      if (closed.length > 0) {
        tx.accept(s.id, { id: crockfordId("tn", 12), kind: "turn", body: { input: replyNotice(closed), ifBusy: "steer" }, cause: "platform:reply" });
      }
      const dismissed = takeDismissed(tx, s.id);
      if (dismissed.length > 0) {
        tx.accept(s.id, { id: crockfordId("tn", 12), kind: "turn", body: { input: dismissedNotice(dismissed), ifBusy: "steer" }, cause: "platform:reply" });
      }
      // A person's message to a Done thread reopens it and the threads above it (5.4).
      // One written before it was marked done does not: it is what was sent elsewhere and corrected since.
      // But a quiet run closed its thread by itself, not knowing of these words (design 027 5.3).
      if (chainOf(sql, s).some((t) => t.done_at !== null && (saidAt > t.done_at || t.done_by === QUIET_RULE))) reopen(tx, s.id);
    }
    // rule:activity: what happens in a thread brings it, and the open threads above it, back from Earlier (5.9).
    if (any) {
      linksOwed(tx, s.id);
      for (const t of chainOf(sql, readSession(sql, s.id)!)) {
        if (t.earlier_at === null || (t.id !== s.id && t.done_at !== null)) continue;
        sql.exec("UPDATE session SET earlier_at = NULL WHERE id = ?", t.id);
        tx.stamp("session", t.id);
      }
    }
    if (s.bot === 1) checkedIn(tx, s, ended);
    // A run's turn may be among them (design 027 5.3). After the above, so what this message said and brought back is in the rows.
    if (ended.length > 0 || s.run_of !== null) turnsOver(tx, readSession(sql, s.id)!, ended, next);
    tx.reblock(s.id);
    return { accepted: true, revision: pub.revision };
  });
}
