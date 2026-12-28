// The platform's own posts in the thread (a notice, a reaction, a history edit): owed in the outbox, sent through
// the thread's one queue.

import type { Dispatch } from "../../durable/dispatch.js";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { THREAD_GROUP, type ThreadPost } from "./contract.js";
import { named } from "./slack-thread.js";

/** A post's waits between tries, or Slack's Retry-After when longer: about nine minutes in all, as the Slack actor's. */
const SCHEDULE = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

/**
 * Owe the thread a post; run the outbox after. A group sends one call at a time, so each keyed post is a group of its
 * own: the run then puts it in the thread's queue at once, before whatever is asked for next. The others name what
 * they change, do not hold the queue, and go one after another.
 */
export function owePost(sql: Sql, post: ThreadPost): void {
  const { key, method } = post;
  if (method === "chat.postMessage" && key === undefined) throw new Error("a posted message needs a key");
  const name = key === undefined ? undefined : `post:${key}`;
  // Replacing a pending row would move it behind later posts on the next wake.
  if (name !== undefined && owed.has(sql, name)) return;
  owed.add(sql, { group: name === undefined ? THREAD_GROUP : `${THREAD_GROUP}:${name}`, ...(name === undefined ? {} : { key: name }), call: "post", body: post, schedule: SCHEDULE });
}

/** Whether a post was taken before: still owed, or known to be sent. One with no key can be made twice, so it is not remembered. */
export function took(sql: Sql, { key }: ThreadPost): boolean {
  if (key === undefined) return false;
  return owed.has(sql, `post:${key}`) || sql.exec("SELECT 1 FROM _created WHERE key = ?", `post:${key}`).length > 0;
}

/** Send one; the code when Slack refuses it for good. */
export function sendPost(dispatch: Dispatch, { method, args, key }: ThreadPost): Promise<string | undefined> {
  const call = { method, args };
  return key === undefined ? dispatch.owed(call) : dispatch.owed(named(call, `post:${key}`), `post:${key}`);
}
