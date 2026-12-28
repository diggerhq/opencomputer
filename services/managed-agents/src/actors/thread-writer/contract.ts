// The thread writer (design 029 3.5, S4): one object per Slack thread, the only thing of the platform's
// that writes to it. It folds the session's stream into what the thread should show, and sends that
// in order. Made in the city of its session's Computer and reached by the id the organization's Slack object keeps for
// the session (claim.ts): one of several made, so it stores nothing before its first `open`, `post` or `erase`. It is
// one session's in one thread for good; when the session is deleted it stays, retired.
//
// Until the handoff (S7) the runner holds every thread: the writer folds and reports, and calls nothing in Slack.

import type { Intent, Writer } from "../../../../../computer/contracts/slack/message-writer.js";

/** How the session's Computer gets the writer's id. */
export { claimThreadWriter } from "./claim.js";

/** What one Slack call should be, and the open message it comes from: the message writer's, which the runner drives too. */
export type { Intent, Writer };

/** A Slack thread: its workspace, its channel, and the `ts` of its first message. A slack surface's `link.slack`. */
export interface SlackThread {
  team: string;
  channel: string;
  ts: string;
}

/** Who may write to the thread. `runner`: the session's own process, as today. */
export type ThreadHolder = "runner" | "platform";

/** The thread's one row. Cursor and fold change in one transaction, with the intents they produce. */
export interface ThreadState {
  org: string;
  thread: SlackThread;
  /** Rises each time the thread changes hands. A call is sent only under the generation it was made in. */
  generation: number;
  holder: ThreadHolder;
  /** The session the thread shows, and the epoch of its log the cursor counts in. */
  session: string;
  epoch: number;
  /** The last seq of the session's log the fold has taken in. */
  cursor: number;
  /** The fold's state, as it serializes itself; null before the first event. */
  fold: unknown;
}

/** The outbox group a thread's calls go in, one after another (durable/outbox.ts). */
export const THREAD_GROUP = "thread";
/**
 * The name of a message the fold opens: the turn it belongs to and its place among that turn's messages, both read from
 * the log, so whoever folds the same log names it the same. It is the key of the call that creates the message. The
 * generation is not in it: a new generation must find what the old one created, not create it again.
 */
export const messageName = (turn: string, nth: number) => `${turn}.${nth}`;
/**
 * The key of a later call on a message (append, stop, update, delete), by its number among that message's calls: a
 * re-fold that makes it again replaces the row, and never sends it twice. The generation a call was made in goes beside
 * the key, and is checked before and after each try.
 */
export const intentKey = (message: string, call: number) => `${message}:${call}`;

export interface ThreadOpen {
  org: string;
  session: string;
  /** The session's slack surface: its id and its thread. */
  surface: { id: string; thread: SlackThread };
  /** The epoch of the session's log at dispatch. */
  epoch: number;
}

/** A post of the platform's own (a notice, a reaction, a button), in the thread's order with the session's messages. */
export interface ThreadPost {
  org: string;
  thread: SlackThread;
  method: string;
  args: Record<string, unknown>;
  /** Names the message a `chat.postMessage` makes: said again under the same key, it is posted once. Required for that method. */
  key?: string;
}

/** What the organization's Slack object, which keeps every session's writer, answers a claim (claim.ts). */
export interface ThreadWriterBinder {
  /**
   * The writer of `session` in the thread named `key` (`sessionKey`): `candidate` when it had none, else the one it
   * has. Null, for good, when another session has the thread or this one is deleted: nothing was stored. Throws while no
   * session has the thread yet.
   */
  threadWriter(key: string, session: string, candidate: string): Promise<string | null>;
}

export interface ThreadWriterRpc {
  /**
   * Owe the thread a post. `taken`: committed when this returns, sent after, retried for about nine minutes; said again
   * it is taken again, whoever holds the thread by then. `not_holder`: the runner writes the thread, so the caller
   * posts it. `gone`: the session is deleted, and nobody does.
   */
  post(input: ThreadPost): Promise<"taken" | "not_holder" | "gone">;
  /**
   * The session is about to produce output for this thread: at dispatch, before the turn goes to the host.
   * Commits which session the thread shows. Said again for every turn; the caller does not wait for it. One for
   * another session or thread, or after `erase`, is dropped with an event.
   */
  open(input: ThreadOpen): Promise<void>;
  /** The row, or null for a thread nothing was opened on. */
  state(): Promise<ThreadState | null>;
  /** The city it runs in, or null when not known. Stores nothing. */
  city(): Promise<string | null>;
  /** The session is deleted: all it stores goes, and no later call or continuation writes or sends. Said again it does nothing more. */
  erase(): Promise<void>;
}
