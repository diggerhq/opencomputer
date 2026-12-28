// What Slack would not take, told to the session (design 029, "S3: the fact for what could not be shown"): the fold's
// `to: "log"` calls. The machine is the log's one writer, so it is asked to record the fact (`host.record`), from
// the outbox: the fact outlives this object, and is sent until the host takes it, has not had the session for ten
// minutes, or could have forgotten the key.

import type { Lost } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { Outcome } from "../../durable/dispatch.js";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import type { Emitter } from "../../telemetry/log-emitter.js";

export const LOST = "lost";
/** Preserve order within a session without making the next session in this thread wait for its predecessor. */
export const lostGroup = (session: string) => `${LOST}:${session}`;
const HOUR_MS = 60 * 60_000;
/** The host knows a key for 24 h after it took it. Said again later the fact is recorded twice, so none is sent this long after it was owed. */
export const LOST_FOR_MS = 23 * HOUR_MS;
/** Waits between tries. `LOST_FOR_MS` alone ends them, not their number: each turn of the session adds one (`lostDue`). */
const SCHEDULE = { first: [60_000, 5 * 60_000, 15 * 60_000], every: HOUR_MS };
/** The host's answer when it has neither the session nor its journal. A host with a rebuilt disk says so too until the session is given back to it. */
const GONE = "session_not_found";
/** Answered so for this long, the session does not come back. */
export const GONE_FOR_MS = 10 * 60_000;

/** When a record was first answered `GONE`: kept, as the tries are minutes apart and the object is evicted between them. */
export const goneTable = (sql: Sql): void => void sql.exec("CREATE TABLE IF NOT EXISTS lost_gone (key TEXT PRIMARY KEY, at INTEGER NOT NULL)");

const KIND = { reply: "message", file: "file", card: "card", ask: "ask", note: "notice" } as const satisfies Record<Lost["what"], string>;

/** A `host.record` call. Said again under the same `idempotencyKey` it records nothing new. */
export interface LostRecord {
  org: string;
  /** When it was first owed, ms: ours, not sent. */
  since: number;
  idempotencyKey: string;
  params: { sessionId: string; type: "delivery.failed"; data: { surfaceId: string; item: { kind: (typeof KIND)[Lost["what"]]; id: string | null }; code: string | null } };
}

const keyOf = (session: string, surface: string, key: string) => `${lostGroup(session)}:${surface}:${key}`;

/** Owe the session the fact, once under `key` (the sender's `lost`). It is kept when this returns, so the fold is through with it. Run the outbox after. */
export function oweLost(sql: Sql, to: { org: string; session: string; surface: string }, key: string, lost: Lost): Outcome {
  const group = lostGroup(to.session);
  const pending = keyOf(to.session, to.surface, key);
  // add replaces a keyed row. A replay must keep the first payload, position and retry deadline, even during a send.
  if (owed.has(sql, pending)) return { type: "done" };
  const body: LostRecord = {
    org: to.org,
    since: Date.now(),
    idempotencyKey: key,
    params: { sessionId: to.session, type: "delivery.failed", data: { surfaceId: to.surface, item: { kind: KIND[lost.what], id: lost.ref ?? null }, code: lost.code ?? null } },
  };
  owed.add(sql, { group, key: pending, call: LOST, body, schedule: SCHEDULE });
  return { type: "done" };
}

/**
 * Send one: `record` answers with the host's code when it refuses. It throws while the answer may change (the host is
 * away, does not have the session yet, or is a build that does not know the fact), and the outbox tries again.
 */
export async function sendLost(sql: Sql, lost: LostRecord, record: (lost: LostRecord) => Promise<string | undefined>, emit: Emitter, over: () => boolean = () => false): Promise<void> {
  const age = Date.now() - lost.since;
  const expired = age >= LOST_FOR_MS;
  const code = expired ? undefined : await record(lost);
  // The writer was erased meanwhile: nothing is kept of it.
  if (over()) return;
  const key = keyOf(lost.params.sessionId, lost.params.data.surfaceId, lost.idempotencyKey);
  if (code !== undefined && (code !== GONE || goneFor(sql, key) < GONE_FOR_MS)) throw new Error(code);
  sql.exec("DELETE FROM lost_gone WHERE key = ?", key);
  if (expired || code === GONE) emit("thread.lost_dropped", { reason: expired ? "late" : "gone", kind: lost.params.data.item.kind, age_ms: age }, "warn");
}

/**
 * A turn of the session goes to its host, so the host is there: what is owed the session is due now, not at its next
 * hour. What the host answered before says nothing any more: with the turn it is given a session it did not have, so
 * the ten minutes begin again. False when nothing is owed, and nothing is written. Run the outbox after.
 */
export function lostDue(tx: Sql, session: string): boolean {
  const group = lostGroup(session);
  if (!owed.pending(tx, group)) return false;
  tx.exec("DELETE FROM lost_gone WHERE substr(key, 1, ?) = ?", group.length + 1, `${group}:`);
  owed.due(tx, group);
  return true;
}

/** How long ago this record was first answered `GONE`; the first time, now. */
function goneFor(sql: Sql, key: string): number {
  sql.exec("INSERT INTO lost_gone (key, at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", key, Date.now());
  return Date.now() - sql.exec<{ at: number }>("SELECT at FROM lost_gone WHERE key = ?", key)[0]!.at;
}

/** Say how many wait and how long the first has: a host that never takes them shows here. */
export function reportLost(sql: Sql, emit: Emitter): void {
  const { count, first } = owed.waiting(sql, LOST);
  if (count) emit("thread.lost_owed", { count, oldest_ms: Date.now() - (first as LostRecord).since }, "warn");
}
