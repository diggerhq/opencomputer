// What Slack would not take, told to the session (design 029, "S3: the fact for what could not be shown"): the fold's
// `to: "log"` calls. The machine is the log's one writer, so it is asked to record the fact (`host.record`), from
// the outbox: the fact outlives this object, and is sent until the host takes it, no longer has the session, or could
// have forgotten the key.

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
/** Waits between tries: the hours go past `LOST_FOR_MS`, which ends it before the dead list would. */
const SCHEDULE = [60_000, 5 * 60_000, 15 * 60_000, ...Array.from({ length: 24 }, () => HOUR_MS)];
/** The host's answer when it has neither the session nor its journal: it does not come back. */
const GONE = "session_not_found";

const KIND = { reply: "message", file: "file", card: "card", ask: "ask", note: "notice" } as const satisfies Record<Lost["what"], string>;

/** A `host.record` call. Said again under the same `idempotencyKey` it records nothing new. */
export interface LostRecord {
  org: string;
  /** When it was first owed, ms: ours, not sent. */
  since: number;
  idempotencyKey: string;
  params: { sessionId: string; type: "delivery.failed"; data: { surfaceId: string; item: { kind: (typeof KIND)[Lost["what"]]; id: string | null }; code: string | null } };
}

/** Owe the session the fact, once under `key` (the sender's `lost`). It is kept when this returns, so the fold is through with it. Run the outbox after. */
export function oweLost(sql: Sql, to: { org: string; session: string; surface: string }, key: string, lost: Lost): Outcome {
  const group = lostGroup(to.session);
  const pending = `${group}:${to.surface}:${key}`;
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
 * away, or is a build that does not know the fact), and the outbox tries again.
 */
export async function sendLost(lost: LostRecord, record: (lost: LostRecord) => Promise<string | undefined>, emit: Emitter): Promise<void> {
  const age = Date.now() - lost.since;
  const code = age >= LOST_FOR_MS ? "late" : await record(lost);
  if (code === undefined) return;
  if (code !== "late" && code !== GONE) throw new Error(code);
  emit("thread.lost_dropped", { reason: code === GONE ? "gone" : "late", kind: lost.params.data.item.kind, age_ms: age }, "warn");
}

/** Say how many wait and how long the first has: a host that never takes them shows here. */
export function reportLost(sql: Sql, emit: Emitter): void {
  const { count, first } = owed.waiting(sql, LOST);
  if (count) emit("thread.lost_owed", { count, oldest_ms: Date.now() - (first as LostRecord).since }, "warn");
}
