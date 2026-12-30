// What every write in Org shares (spec 35.1, 37.3, 40.4, 40.6). One `Tx` per transaction:
//
//   const out = transact(sql, Date.now(), (tx) => { …reads and writes through tx… });
//
// `transact` runs `fn` in one `sql.transaction` and, at its end, writes the owed calls that follow
// from it: `Live.publish` (keyed `live:feed`) when a version was allocated, and a wake for each
// session an occurrence wakes (spec 40.6). The caller then runs `owed.run` (the Durable Object does,
// after every method).
//
// Rules of use:
// - Every changed feed row is stamped: `tx.stamp(table, ...key)` after the write, or write
//   `version = tx.version()` yourself. All rows of one transaction share the one version.
// - A row that leaves the feed is removed with `tx.remove(table, ...key)` (deletes, and writes the
//   `gone` row), or `tx.gone(kind, id, audiences)` when the caller deleted it.
// - Calls to other actors are owed calls: `tx.sendAccess`, `tx.start`, `tx.stop`, `tx.destroy`,
//   `tx.interrupt`, or `tx.owe` for another one. Org's Durable Object knows how to send each `call`.


import type { BotAudience } from "../../api-objects/bot.js";
import type { Origin } from "../../api-objects/objects.js";
import { answersOne, type AttachmentMeta, type Row } from "./contract.js";
import type { Summary } from "../session-log/contract.js";
import { byOf, type Principal } from "../../auth/principal.js";
import { crockfordId } from "../../ids/crockford.js";
import { firstTurnId } from "../../ids/session-ids.js";
import type { Sql } from "../../durable/sql.js";
import { owed, type Owed } from "../../durable/outbox.js";
import { FEED_TABLES, type FeedTable } from "./schema.js";
import { NOTICE_RETRY_MS, WAKE_DEBOUNCE_MS } from "./limits.js";
import { isConversation, readSession, type Raw, type SessionRec } from "./records.js";
import { audienceOf } from "./audience.js";
import { summaryOf } from "./summary.js";
import { refusalIsTheirs } from "./derive.js";
import { HANDUP_CALL, HANDUP_CAUSE, handUpAhead } from "./hand-up.js";
import { rowOf } from "./feed-rows.js";
import { nameTrack } from "./legacy-projection.js";

/**
 * The occurrence kinds that wake a thread's parent (design 026 5.5): the child went idle after a turn, or
 * stopped on a question, and no person caused that turn. And those the Slack echo posts (spec 40.6).
 */
const WAKE_KINDS = new Set(["turn.completed", "turn.failed", "ask.opened"]);
const ECHO_KINDS = new Set(["turn.refused", "machine.changed"]);
// ------------------------------------------------------------------ the transaction

export interface OccurInput {
  key: string;
  kind: string;
  sessionId?: string | null;
  trackId?: string | null;
  by: string | null;
  audience: string;
  at?: number;
  /** Of a turn's end: why that turn ran (design 026 5.7). A turn a person caused (`person`, or `answer:<need>` from a need's card) wakes nobody. */
  cause?: string | null;
}

export interface OpInput {
  by: string;
  name: string;
  args: unknown;
  /** What `undo` applies; null for none. */
  inverse: unknown;
  /** The fields this operation set, with the values it gave them: `undo` applies only if they still hold. */
  fields: Record<string, unknown>;
  sessionId?: string | null;
  trackId?: string | null;
  /** Why the turn this operation sent ran (design 026 6): `person`, `agent:<id>`, `report:<id>`, `platform:<rule>`. */
  cause?: string | null;
  audience: string;
}

/** What a thread is started with. */
export interface StartInput {
  harness?: string;
  trace?: string;
  firstInput?: string;
  /** Default: the session's first turn id. */
  turnId?: string;
  /** Whose words the first input is. Default: the platform. */
  as?: Principal;
  attachments?: AttachmentMeta[];
  /** What the first input answers in Slack, for a published bot: the message it goes under, if any, and the Slack user who wrote it. */
  asked?: { root?: string; person?: string };
  /** Why the first input's turn runs, when it is not just its sender's message: a need's answer (`answer:<need>`). */
  cause?: string;
  /** The run of a schedule the first input is of (design 027): its cause, and what its sender writes back to. */
  runId?: string;
  /**
   * Its row on its computer and nothing more: no runner comes up until an entry arrives. How a bot's conversation
   * is made (design 028 3.4), which may be for a person who never writes to it.
   */
  idle?: true;
}

/**
 * A turn's body as the edge's own `accept` of it sends it (http/api/session-routes.ts), so a duplicate's hash matches.
 * `asked` is of a message to a bot in Slack, which the edge sends none of: while a turn runs it joins that one, as in
 * the main app's threads, and is answered there.
 */
export const firstTurn = ({ firstInput, attachments, asked }: StartInput) => ({ input: firstInput, ifBusy: asked ? "steer" : "queue", ...(attachments?.length ? { attachments } : {}), ...(asked ? { asked } : {}) });

export interface NewSession {
  id: string;
  owner: string;
  ownerName?: string | null;
  ownerEmail?: string | null;
  origin: Origin;
  slackThreadKey?: string | null;
  machine: string;
  createdBy: string;
  title?: string | null;
  titleBy?: string | null;
  writers?: "members" | string[];
  metadata?: Record<string, string>;
  summary: Summary;
  createHash?: string | null;
  createdAt?: number;
  revision?: number;
  aside?: string | null;
  /** Default: `audienceOf(owner, origin)`. */
  audience?: string;
  /** The thread it is under (design 026 5.4); none for a top-level thread. */
  parentSession?: string | null;
  /** Who placed it where it is. Default: `createdBy`. */
  placedBy?: string | null;
  position?: number;
  doneAt?: number | null;
  /** `actor` for a person's actor (org/actor.ts); none for a thread. */
  role?: "actor" | null;
  /** The run of a schedule it is (design 027). */
  runOf?: string | null;
  /** A bot (design 028). */
  bot?: boolean;
  /** The key it is addressed by beneath its bot (design 028 3.2): a conversation. */
  conversationKey?: string | null;
  /** A published bot, with who may talk to it and the bot it is of (design 031 1). It takes no message until it is opened. */
  published?: { audience: BotAudience; from: string | null };
}

/** The body of the owed `Live.publish`: the range of feed versions. */
export type PublishOwed = { from: number; to: number };

/** The body of the owed `SessionLog.wake`: the occurrences to tell of. One owed by the release before this says a range. */
export type WakeOwed = { ns?: number[]; fromN?: number; toN?: number };
export const wokenBy = (w: WakeOwed): number[] => w.ns ?? Array.from({ length: w.toN! - w.fromN! + 1 }, (_, i) => w.fromN! + i);

export class Tx {
  private v: number | null = null;
  private woke: number[] = [];
  /** Where the acting agent's tool call is in its own log (design 026 5.1), when the edge said: `apply` sets it. */
  anchor: { session: string; turn?: string; call?: string; seq?: number } | null = null;

  constructor(
    readonly sql: Sql,
    readonly now: number,
  ) {}

  /** The one new `meta.version` of this transaction, allocated on first use. */
  version(): number {
    if (this.v === null) this.v = this.sql.exec<{ version: number }>("UPDATE meta SET version = version + 1 WHERE k = 1 RETURNING version")[0]!.version;
    return this.v;
  }

  /** The id of the last operation this transaction wrote: what a mutation's reply names, for Undo. */
  lastOp: string | null = null;

  /** Whether this transaction changed the feed. */
  get changed(): boolean {
    return this.v !== null;
  }

  /** Set a row's `version` to this transaction's. */
  stamp(table: FeedTable, ...key: string[]): void {
    const columns = FEED_TABLES[table] as readonly string[];
    if (key.length !== columns.length) throw new Error(`stamp ${table}: ${columns.length} key value(s)`);
    this.sql.exec(`UPDATE ${table} SET version = ? WHERE ${columns.map((c) => `${c} = ?`).join(" AND ")}`, this.version(), ...key);
  }

  /** A row left the feed for these audiences (spec 35.1, "Removing a row"). */
  gone(kind: FeedTable, id: string, audiences: string[]): void {
    for (const audience of new Set(audiences)) {
      this.sql.exec("INSERT OR REPLACE INTO gone (kind, id, audience, version, at) VALUES (?, ?, ?, ?, ?)", kind, id, audience, this.version(), this.now);
    }
  }

  /** Delete a feed row and write its `gone` row. False when there was none. */
  remove(table: FeedTable, ...key: string[]): boolean {
    const columns = FEED_TABLES[table] as readonly string[];
    const where = columns.map((c) => `${c} = ?`).join(" AND ");
    const row = this.sql.exec<{ audience: string }>(`DELETE FROM ${table} WHERE ${where} RETURNING audience`, ...key)[0];
    if (!row) return false;
    this.gone(table, key[key.length - 1]!, [row.audience]);
    return true;
  }

  /** Write an occurrence with a new `meta.occ`; idempotent by `key`. True when it was written. */
  occur(o: OccurInput): boolean {
    if (this.sql.exec("SELECT 1 FROM occurrence WHERE key = ?", o.key).length > 0) return false;
    const n = this.sql.exec<{ occ: number }>("UPDATE meta SET occ = occ + 1 WHERE k = 1 RETURNING occ")[0]!.occ;
    this.sql.exec(
      "INSERT INTO occurrence (n, key, kind, session_id, track_id, by, at, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      n,
      o.key,
      o.kind,
      o.sessionId ?? null,
      o.trackId ?? null,
      o.by,
      o.at ?? this.now,
      o.audience,
    );
    if (WAKE_KINDS.has(o.kind) && o.cause !== "person" && !answersOne(o.cause)) this.woke.push(n);
    if (ECHO_KINDS.has(o.kind)) owed.add(this.sql, { group: `slack:${o.sessionId ?? "machine"}`, call: "Slack.notify", body: { n }, schedule: NOTICE_RETRY_MS });
    return true;
  }

  /** Tell the thread above this one of its last turn after all: it ended with nothing to say, and since then something was raised in it (schedule-result.ts). */
  wake(sessionId: string): void {
    const n = this.sql.exec<{ n: number | null }>("SELECT MAX(n) AS n FROM occurrence WHERE session_id = ? AND kind IN ('turn.completed', 'turn.failed')", sessionId)[0]!.n;
    if (n !== null) this.woke.push(n);
  }

  /** An occurrence Org itself causes, of a session: keyed by this transaction's version, so one per kind, session and transaction. */
  occurFor(kind: string, s: Pick<SessionRec, "id" | "audience">, by: string | null): boolean {
    return this.occur({ key: `${s.id}:org:${this.version()}:${kind}`, kind, sessionId: s.id, by, audience: s.audience });
  }

  /**
   * The anchor of a row written now on a session (design 026 5.1): the acting agent's call when it
   * acts on its own session, else the last sequence number Org knows of. `seq` is always set.
   */
  anchorFor(sessionId: string): { seq: number; call: string | null; turn: string | null } {
    const s = readSession(this.sql, sessionId);
    const last = s ? summaryOf(s).lastSeq : 0;
    const a = this.anchor?.session === sessionId ? this.anchor : null;
    return { seq: a?.seq ?? last, call: a?.call ?? null, turn: a?.turn ?? null };
  }

  /** The operation's row (spec 19.3): in the feed, with the session's `lastSeq` when it was applied. Its id. */
  op(o: OpInput): string {
    const id = crockfordId("op");
    const anchor = o.sessionId && readSession(this.sql, o.sessionId) ? this.anchorFor(o.sessionId) : null;
    this.sql.exec(
      "INSERT INTO op (id, at, by, name, args, inverse, fields, session_id, track_id, at_seq, at_call, turn_id, cause, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      this.now,
      o.by,
      o.name,
      JSON.stringify(o.args ?? null),
      o.inverse === null || o.inverse === undefined ? null : JSON.stringify(o.inverse),
      JSON.stringify(o.fields),
      o.sessionId ?? null,
      // `op.track_id` is no longer written (design 026 6.3).
      null,
      anchor?.seq ?? null,
      anchor?.call ?? null,
      anchor?.turn ?? null,
      o.cause ?? null,
      this.version(),
      o.audience,
    );
    this.lastOp = id;
    return id;
  }

  /** Insert a session (spec 40.1, 40.7), placed where it is said to be. The caller owes `start`. */
  addSession(n: NewSession): SessionRec {
    const audience = n.audience ?? audienceOf(n.owner, n.origin);
    const active = n.summary.lastActiveAt ? Date.parse(n.summary.lastActiveAt) : NaN;
    this.sql.exec(
      `INSERT INTO session (id, owner, owner_name, owner_email, origin, slack_thread_key, machine, role, created_at, created_by, title, title_by,
         writers, aside, metadata, blocked, revision, summary, create_hash, last_active_at, version, audience,
         parent_session, position, placed_by, done_at, run_of, bot, bot_by, conversation_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      n.id,
      n.owner,
      n.ownerName ?? null,
      n.ownerEmail ?? null,
      JSON.stringify(n.origin),
      n.slackThreadKey ?? null,
      n.machine,
      n.role ?? null,
      n.createdAt ?? this.now,
      n.createdBy,
      n.title ?? null,
      n.titleBy ?? null,
      JSON.stringify(n.writers ?? "members"),
      n.aside ?? null,
      n.metadata ? JSON.stringify(n.metadata) : null,
      n.revision ?? 0,
      JSON.stringify(n.summary),
      n.createHash ?? null,
      Number.isFinite(active) ? active : (n.createdAt ?? this.now),
      this.version(),
      audience,
      n.parentSession ?? null,
      n.position ?? n.createdAt ?? this.now,
      n.placedBy === undefined ? n.createdBy : n.placedBy,
      n.doneAt ?? null,
      n.runOf ?? null,
      n.bot ? 1 : 0,
      n.bot ? n.createdBy : null,
      n.conversationKey ?? null,
    );
    // Whom it acts as is fixed here, and never written again (bot-state.ts).
    // The only place a subject is given. A key says "person" from the Computer's copy of it, taken at start, and is
    // believed (edge/session-key-door.ts), so a session that exists never gets one later (test/opencomputer-key.test.ts).
    const subject = n.published ? `bot:${n.id}` : n.parentSession ? (readSession(this.sql, n.parentSession)?.subject ?? null) : null;
    if (subject !== null) this.sql.exec("UPDATE session SET subject = ?, bot_audience = ?, published_from = ? WHERE id = ?", subject, n.published ? JSON.stringify(n.published.audience) : null, n.published?.from ?? null, n.id);
    if (n.parentSession) this.thing(n.parentSession);
    return readSession(this.sql, n.id)!;
  }

  /**
   * A thread got a thread or a result under it, or came to top level (design 026 5.9): the top-level thread
   * above it is a thing from now on. `thing_since` is set once and never cleared.
   */
  thing(sessionId: string): void {
    let at = readSession(this.sql, sessionId);
    for (let hops = 0; at && at.parent_session !== null && hops < 64; hops++) at = readSession(this.sql, at.parent_session);
    if (!at) return;
    // To a client from before threads had parents, a thread with a thread under it is a track (legacy-projection.ts).
    nameTrack(this.sql, () => this.version(), at);
    if (at.thing_since !== null) return;
    const has =
      this.sql.exec("SELECT 1 FROM session WHERE parent_session = ? LIMIT 1", at.id).length > 0 || this.sql.exec("SELECT 1 FROM result WHERE session_id = ? LIMIT 1", at.id).length > 0 ||
      // Its runs will be threads under it: a thing from when it is set, not from its first run.
      this.sql.exec("SELECT 1 FROM schedule WHERE session_id = ? AND action = 'session' AND status != 'ended' LIMIT 1", at.id).length > 0;
    if (has) this.sql.exec("UPDATE session SET thing_since = ?, version = ? WHERE id = ?", this.now, this.version(), at.id);
  }

  /**
   * Recompute a session's `blocked` (design 026 guarantee 2, the rule of `blocked` in work/derive.ts):
   * an open need, an open ask, a failed last turn, or a refused newest input. Stamps when it changed.
   */
  reblock(sessionId: string): boolean {
    const s = readSession(this.sql, sessionId);
    if (!s) return false;
    const summary = summaryOf(s);
    const needs = this.sql.exec("SELECT 1 FROM need WHERE session_id = ? AND state = 'open' LIMIT 1", sessionId).length > 0;
    const blocked = needs || waitsBesideNeeds(summary) ? 1 : 0;
    if (blocked === s.blocked) return false;
    this.sql.exec("UPDATE session SET blocked = ?, version = ? WHERE id = ?", blocked, this.version(), sessionId);
    return true;
  }

  // ---------------------------------------------------------------- owed calls (spec 35.1)

  /** A call Org owes another actor because of this transaction. The Durable Object's `send` must know `call`. */
  owe(o: Owed): void {
    owed.add(this.sql, o);
  }

  /** `SessionLog.setAccess` and `Computer.setAccess` for a session, computed from the rows when sent. */
  sendAccess(sessionId: string): void {
    this.owe({ group: sessionId, key: `access:log:${sessionId}`, call: "SessionLog.setAccess", body: { sessionId } });
    this.owe({ group: sessionId, key: `access:host:${sessionId}`, call: "Computer.setAccess", body: { sessionId } });
  }

  /**
   * `Computer.start` for a session, its spec built from the rows when sent. `firstInput`: a turn accepted
   * before it (spec 40.7 step 3), as `turnId` (else the session's first turn id) from `as` (else the platform).
   */
  start(sessionId: string, extra: StartInput = {}): void {
    if (extra.firstInput !== undefined) {
      this.accept(sessionId, { id: extra.turnId ?? firstTurnId(sessionId), kind: "turn", body: firstTurn(extra), trace: extra.trace, runId: extra.runId, cause: extra.cause, starts: true }, extra.as);
    }
    this.owe({ group: sessionId, key: `start:${sessionId}`, call: "Computer.start", body: { sessionId, harness: extra.harness, trace: extra.trace, ...(extra.idle ? { idle: true } : {}) } });
  }

  /**
   * An entry to a session's inbox, from `as` (else the platform): `SessionLog.accept`, owed. `cause`: why a
   * turn the platform sends runs (design 026 5.7); one sent as a person or an agent says so by its principal.
   * `runId`: the run of a schedule it is the turn of. It goes on its own, not behind what else is owed the thread,
   * tried for less than RUN_PENDING_MAX_MS, and the sender writes back what became of it (schedule-result.ts).
   * `starts`: it is what the thread was started with, so its log takes it from whoever started it.
   * `apart`: it goes in a line of its own, so that waiting for room in the inbox it holds nothing else owed the thread.
   */
  accept(sessionId: string, entry: { id: string; kind: string; body: unknown; trace?: string; cause?: string; runId?: string; starts?: boolean; apart?: boolean }, as?: Principal): void {
    const run = entry.runId === undefined ? null : `run:${entry.runId}`;
    const cause = run ?? entry.cause;
    const group = run ?? (entry.apart ? `apart:${sessionId}` : sessionId);
    // Another turn for a bot's own thread while its feed holds what it was not told (design 028 4.2): that goes first.
    if (entry.kind === "turn" && entry.cause !== HANDUP_CAUSE && handUpAhead(this, sessionId)) this.owe({ group, call: HANDUP_CALL, body: { sessionId, ahead: true } });
    this.owe({
      group,
      ...(run === null ? {} : { key: run, schedule: NOTICE_RETRY_MS }),
      call: "SessionLog.accept",
      body: { sessionId, id: entry.id, kind: entry.kind, body: entry.body, ...(entry.trace ? { trace: entry.trace } : {}), ...(cause ? { cause } : {}), ...(entry.runId ? { runId: entry.runId } : {}), ...(entry.starts ? { starts: true } : {}), ...(as ? { principal: as } : {}) },
    });
  }

  /** An `interrupt` entry to a session's inbox, as the platform (spec 39, `thread.done`). */
  interrupt(sessionId: string): void {
    this.accept(sessionId, { id: `int_${this.version()}_${sessionId}`, kind: "interrupt", body: {} });
  }

  /** `Computer.stop`: the runner of a session that is being removed. */
  stop(sessionId: string, machine: string): void {
    this.owe({ group: sessionId, call: "Computer.stop", body: { sessionId, machine } });
  }

  /** `SessionLog.destroy`: the log of a session that was removed. */
  destroy(sessionId: string): void {
    this.owe({ group: sessionId, call: "SessionLog.destroy", body: { sessionId } });
  }

  /**
   * Run `fn` so that its writes are undone if it answers a refusal (`ok: false`) or throws: a
   * refused mutation changes no row (spec 37.3 step 4), whatever it wrote before it refused.
   */
  attempt<T extends { ok: boolean }>(fn: () => T): T {
    const before = { v: this.v, woke: this.woke.length };
    let out: T | undefined;
    try {
      this.sql.transaction(() => {
        out = fn();
        if (!out.ok) throw ROLLBACK;
      });
    } catch (error) {
      this.v = before.v;
      this.woke.length = before.woke;
      if (error !== ROLLBACK) throw error;
    }
    return out as T;
  }

  /**
   * The transaction's end: the owed publish and wakes. `transact` calls it. A target's wakes within
   * WAKE_DEBOUNCE_MS of its first go as one turn, its digest built from the rows when it is sent.
   */
  end(): void {
    if (this.v !== null) owed.add(this.sql, { group: "live", key: "live:feed", call: "Live.publish", body: { from: this.v - 1, to: this.v } satisfies PublishOwed });
    for (const n of this.woke) {
      for (const target of wakeTargets(this.sql, n)) this.wakeWith(target, [n], this.now + WAKE_DEBOUNCE_MS);
    }
  }

  /** Wake a thread at `at` with what occurrences `ns` say, or with its wake that waits already. */
  wakeWith(sessionId: string, ns: number[], at: number): void {
    owed.debounce(
      this.sql,
      { group: `wake:${sessionId}`, call: "SessionLog.wake", body: { sessionId, id: crockfordId("tn", 12), ns }, at, schedule: NOTICE_RETRY_MS },
      (pending) => {
        const p = pending as WakeOwed;
        return { ...p, ns: [...new Set([...wokenBy(p), ...ns])] };
      },
    );
  }
}

const ROLLBACK = Symbol("rollback");

/** What a thread waits on a person for beside its needs: an open ask, a failed last turn, or a refused newest input. */
export const waitsBesideNeeds = (summary: Summary): boolean => summary.asks.some((a) => a.status === "open") || summary.lastTurn?.status === "failed" || refusedNewest(summary);

/** Whether the newest turn entry of the inbox that counts was refused: `refusedInput` of org/derive.ts, over a summary. */
function refusedNewest(summary: Summary): boolean {
  let newest: Summary["inbox"][number] | null = null;
  for (const e of summary.inbox ?? []) if (e.kind === "turn" && (e.error === null || refusalIsTheirs(e)) && (newest === null || e.at >= newest.at)) newest = e;
  return newest !== null && newest.error !== null;
}

/**
 * The session occurrence `n` wakes (design 026 5.5): the parent of the thread it is of. Never by the
 * parent's own act, and never a Done parent: a report to it is not delivered (5.4).
 */
function wakeTargets(sql: Sql, n: number): string[] {
  const o = sql.exec<{ session_id: string | null; by: string | null }>("SELECT session_id, by FROM occurrence WHERE n = ?", n)[0];
  const child = o?.session_id ? readSession(sql, o.session_id) : null;
  const parent = child?.parent_session ? readSession(sql, child.parent_session) : null;
  if (!o || !parent || parent.id === child!.id || parent.done_at !== null || o.by === `agent:${parent.id}`) return [];
  // A conversation's turns reach its bot by the hand-up (design 028 4.2), not one wake each.
  if (isConversation(sql, child!)) return [];
  return [parent.id];
}

/** One Org transaction: `fn` over a `Tx`, then the owed publish and wakes, all or nothing. */
export function transact<T>(sql: Sql, now: number, fn: (tx: Tx) => T): T {
  return sql.transaction(() => {
    const tx = new Tx(sql, now);
    const out = fn(tx);
    tx.end();
    return out;
  });
}

/** The rows and gone entries of one version, with audiences: what `Live.publish('feed', …)` carries (spec 40.4). */
export function changesAt(sql: Sql, version: number): { rows: (Row & { audience: string })[]; gone: { kind: string; id: string; audience: string }[] } {
  const rows: (Row & { audience: string })[] = [];
  for (const table of Object.keys(FEED_TABLES) as FeedTable[]) {
    for (const raw of sql.exec<Raw>(`SELECT * FROM ${table} WHERE version = ?`, version)) rows.push(rowOf(sql, table, raw));
  }
  // With the `track` entries an older client reads (legacy-projection.ts): `publishFrame` sorts them.
  const gone = sql.exec<{ kind: string; id: string; audience: string }>("SELECT kind, id, audience FROM gone WHERE version = ?", version);
  return { rows, gone };
}

export { byOf };
