// The platform's own posts in the thread (a notice, a reaction, a history edit): owed in the outbox, sent through
// the thread's one queue.

import type { Dispatch } from "../../durable/dispatch.js";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { THREAD_GROUP, type ThreadPost, type ThreadState } from "./contract.js";
import { named } from "./slack-thread.js";
import { samePlace } from "./store.js";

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

/**
 * Why a post is not this writer's to send, or undefined. What the writer stored says where it writes and as whom; what
 * the caller says is only compared with it. The main app's posts to a thread its runner writes are answered as they
 * always were (`not_holder`), before anything is compared.
 */
export function misplaced(state: ThreadState | null, { org, thread, args }: ThreadPost): "wrong_place" | "not_held" | undefined {
  if (thread.bot === undefined && state?.thread.bot === undefined && state?.holder !== "platform") return undefined;
  const elsewhere = (named: unknown, own: string | null) => typeof named === "string" && named !== own;
  if (!state || state.org !== org || !samePlace(state.thread, thread) || elsewhere(args.channel, state.thread.channel)) return "wrong_place";
  if (thread.bot !== undefined && thread.ts !== null && elsewhere(args.thread_ts, thread.ts)) return "wrong_place";
  return state.holder === "platform" ? undefined : "not_held";
}

/**
 * Whether a post was taken before: still owed, or sent. One with no key can be made twice, so it is not remembered.
 * A bot's that is in Slack is `said`. One whose tries ended with no answer of Slack's is not taken: owed again under its
 * key, it is looked for before it is posted. The main app's is taken either way, as it always was.
 */
export function took(sql: Sql, { key, thread }: ThreadPost): "taken" | "said" | undefined {
  if (key === undefined) return undefined;
  if (owed.has(sql, `post:${key}`)) return "taken";
  const sent = sql.exec<{ id: string | null }>("SELECT id FROM _created WHERE key = ?", `post:${key}`)[0];
  if (thread.bot === undefined) return sent && "taken";
  return sent?.id ? "said" : undefined;
}

/** Send one; the code when Slack refuses it for good. */
export function sendPost(dispatch: Dispatch, { method, args, key }: ThreadPost): Promise<string | undefined> {
  const call = { method, args };
  return key === undefined ? dispatch.owed(call) : dispatch.owed(named(call, `post:${key}`), `post:${key}`);
}
