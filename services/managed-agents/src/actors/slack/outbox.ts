// What the Slack actor owes itself: an item from Slack, processed in its thread's order.

import { owed } from "../../durable/outbox.js";
import { type Sql } from "../../durable/sql.js";
import { threads } from "./tables.js";
import { writers } from "./writers.js";

/** A Slack item's waits between tries (five in all), then the dead list. */
const PROCESS_SCHEDULE = [2_000, 4_000, 8_000, 16_000];

/** An item from Slack owed a `process` call, in its thread's order (40.11 step 2), in the caller's transaction. */
export function oweProcess(tx: Sql, threadKey: string, job: unknown): void {
  owed.add(tx, { group: processGroup(threadKey), call: "process", body: job, schedule: PROCESS_SCHEDULE });
}

/** The owed group of a thread's items (`<channel>:<thread ts>`). */
export const processGroup = (threadKey: string): string => `thread:${threadKey}`;

/** A post's waits between tries (a rate limit's Retry-After when longer), about nine minutes in all, then the dead list. */
export const POST_SCHEDULE = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

/** An owed post. `writer`: the writer of `thread` when it was owed, which is asked to take it, by `key` once. */
export interface OwedPost {
  method: string;
  body: Record<string, unknown>;
  writer?: { id: string; thread: string; key?: string };
}

/**
 * A Slack Web API call owed in a thread's order (a notice, the status taken off), in the caller's transaction. Whether it
 * goes by the thread's writer is settled here: a retry after the session was deleted must not be sent past a writer that
 * may have taken it.
 */
export function owePost(tx: Sql, threadKey: string, method: string, body: Record<string, unknown>): void {
  const session = threads.sessionOf(tx, threadKey);
  const id = session && writers.idOf(tx, session);
  const post: OwedPost = { method, body, ...(id ? { writer: { id, thread: threadKey, ...(method === "chat.postMessage" ? { key: crypto.randomUUID() } : {}) } } : {}) };
  owed.add(tx, { group: postGroup(threadKey), call: "post", body: post, schedule: POST_SCHEDULE });
}

/** The owed group of a thread's posts. */
export const postGroup = (threadKey: string): string => `post:${threadKey}`;
