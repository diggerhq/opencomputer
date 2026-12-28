// What Slack would not take, told to the session (design 029, "S3: the fact for what could not be shown"): the fold's
// `to: "log"` calls. The machine is the log's one writer, so it is asked to record the fact (`host.record`), from
// the outbox: the fact outlives this object, and is sent until it is taken.

import type { Lost } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { Outcome } from "../../durable/dispatch.js";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";

export const LOST = "lost";
/** Preserve order within a session without making the next session in this thread wait for its predecessor. */
export const lostGroup = (session: string) => `${LOST}:${session}`;
const EVERY_MS = 60_000;

const KIND = { reply: "message", file: "file", card: "card", ask: "ask", note: "notice" } as const satisfies Record<Lost["what"], string>;

/** A `host.record` call. Said again under the same `idempotencyKey` it records nothing new. */
export interface LostRecord {
  org: string;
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
    idempotencyKey: key,
    params: { sessionId: to.session, type: "delivery.failed", data: { surfaceId: to.surface, item: { kind: KIND[lost.what], id: lost.ref ?? null }, code: lost.code ?? null } },
  };
  owed.add(sql, { group, key: pending, call: LOST, body, schedule: { every: EVERY_MS } });
  return { type: "done" };
}
