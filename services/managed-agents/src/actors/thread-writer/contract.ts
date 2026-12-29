// The thread writer (design 029 3.5, S4): one object per Slack thread, the only thing of the platform's
// that writes to it. It folds the session's stream into what the thread should show, and sends that
// in order. Made in the city of its session's Computer and reached by the id the organization's Slack object keeps for
// the session (claim.ts): one of several made, so it stores nothing before its first `open`, `post` or `erase`. It is
// one session's in one thread for good; when the session is deleted it stays, retired.
//
// A place names the app that writes in it, and that app's token is the only one the writer sends with. A published bot's
// place is the platform's from its first message (design 031, 6.2): its runner knows nothing of Slack. The main app's is
// the runner's until the handoff (S7): the writer folds and reports, and calls nothing in Slack.

import type { Intent, Writer } from "../../../../../computer/contracts/slack/message-writer.js";
import type { SessionFacts } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { FedDelta, FedEvent } from "./feed.js";

/** How the session's Computer gets the writer's id. */
export { claimThreadWriter } from "./claim.js";

/** What one Slack call should be, and the open message it comes from: the message writer's, which the runner drives too. */
export type { Intent, Writer };

/**
 * A place in Slack that one writer writes in, for one app: a thread, by the `ts` of its first message, or a whole
 * direct message (`ts` null), where each turn says which thread of it is answered, if any (`ThreadOpen.asked`).
 */
export interface SlackThread {
  team: string;
  channel: string;
  ts: string | null;
  /** The published bot whose own app writes here. Absent: the organization's main app. */
  bot?: string;
}

/** What someone asked a bot for in Slack: the turn it began, the thread it was said in, and who said it. */
export interface AskedTurn {
  turn: string;
  /** Which dispatch it was (`ThreadOpen.dispatched`): one `open` may tell of several turns. */
  dispatched: number;
  /** Absent: where the place itself is, so the top level of a direct message. */
  root?: string;
  /** Their Slack user id. */
  person?: string;
}

/** Who may write to the thread. `runner`: the session's own process, as today for the main app's. */
export type ThreadHolder = "runner" | "platform";

/** The thread's one row. Cursor and fold change in one transaction, with the intents they produce. */
export interface ThreadState {
  org: string;
  /** The machine whose Computer runs the session: the one that asks the host to record what the thread could not show. */
  machine: string;
  thread: SlackThread;
  /** Rises each time the thread changes hands. A call is sent only under the generation it was made in. */
  generation: number;
  holder: ThreadHolder;
  /** The session the thread shows, and the epoch of its log the cursor counts in. */
  session: string;
  epoch: number;
  /** The last seq of the session's log the fold has taken in. */
  cursor: number;
  /** What the feed keeps (feed.ts `Kept`): the fold, the calls that were out, and the reader; null before the first is kept. */
  fold: unknown;
}

/** What the thread says of the session it shows, which no event of the log carries. */
export interface ThreadAbout {
  facts: SessionFacts;
  title: string;
  /** The Slack user the session's status is shown to when a call names no person. */
  starter: string;
}

/** The outbox group a thread's calls go in, one after another (durable/outbox.ts). */
export const THREAD_GROUP = "thread";
/** The alarm purpose the log is read again on, beside the outbox's (durable/alarms.ts): one alarm for the object. */
export const REREAD_PURPOSE = "reread";
/**
 * While a turn runs, the log is asked what it holds that the thread was not told: this long after the log's own word
 * was last heard (or the turn's `open`), then after twice as long, and so on up to `REREAD_SLOWEST_MS`. The feed's
 * calls are the fast path and this is the net: a turn that is heard from is read after 10 s of silence, and one the
 * log never ends costs about 300 reads in its day, not 8640.
 */
export const REREAD_MS = 10_000;
/** The longest the log is left unread while a turn runs. */
export const REREAD_SLOWEST_MS = 5 * 60_000;
/** A turn that `open` announced and the log never came to hold is waited for this long. */
export const NOT_BEGUN_MS = 15 * 60_000;
/** A turn the log never ends is read again for this long after its `open`. */
export const REREAD_MOST_MS = 24 * 60 * 60_000;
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
  /** The name of the machine the caller's Computer is (actors/addresses.ts `computerOf`). */
  machine: string;
  session: string;
  /** The session's slack surface: its id and its thread. */
  surface: { id: string; thread: SlackThread };
  /** The epoch of the session's log at dispatch. */
  epoch: number;
  /**
   * Which dispatch it was, as the session's Computer numbers them: a later turn's is higher, the same `open` said again
   * has the same. One below what the writer took is late, and dropped. `seq` cannot say it: two turns may share one.
   */
  dispatched: number;
  /**
   * The last seq the log held at this dispatch: the turn it announces comes after it, and the writer waits for that one.
   * `seq` is lower when an earlier turn's `open` never arrived: where to read from, not what to wait for.
   */
  head: number;
  /** The turn sent to the host when its id is known. Several inbox entries can share one log head. */
  turnId?: string;
  /** For a bot's place: this turn, and any whose own `open` may not have arrived. */
  asked?: AskedTurn[];
  about: ThreadAbout;
  /**
   * The last seq the session's log held when the thread first came to show this session: the fold begins after it.
   * 0 for a session that begins in this thread.
   */
  seq?: number;
}

/** Whose report it is: the session, and the epoch of its log. One for a session the thread no longer shows is dropped. */
export interface ThreadFed {
  session: string;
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
   *
   * `bot`: the place is that published bot's, and `key` its conversation's (`slackKey`). It is the session's only when
   * that conversation is the session, and who has the main app's thread there is not asked.
   */
  threadWriter(key: string, session: string, candidate: string, bot?: string): Promise<string | null>;
}

export interface ThreadWriterRpc {
  /**
   * Owe the thread a post. `taken`: committed when this returns, sent after, retried for about nine minutes; said again
   * it is taken again, whoever holds the thread by then. `not_holder`: the runner writes the thread, so the caller
   * posts it: said of the main app's place alone. `gone`: the session is deleted, and nobody does. `refused`: the post
   * names another place or another app than this writer's, and nobody posts it: under any other app it would be said by
   * someone else.
   */
  post(input: ThreadPost): Promise<"taken" | "not_holder" | "gone" | "refused">;
  /**
   * The session is about to produce output for this thread: at dispatch, before the turn goes to the host.
   * Commits which session the thread shows. Said again for every turn; the caller does not wait for it, and owes
   * one that failed. One for another session or thread, or after `erase`, is dropped with an event, and nothing below
   * happens. It arms the object's alarm to read the session's log again until the turn has ended (`REREAD_MS`):
   * what is said after it is best effort, and the log is what the thread comes to show either way.
   */
  open(input: ThreadOpen): Promise<void>;
  /**
   * Journal events on their way to the log, said beside the append and not after it: the fold takes them at once, and
   * only what extends a reply that exists goes to Slack before `committed` says the log holds them.
   */
  events(input: ThreadFed & { events: FedEvent[] }): Promise<void>;
  /** Live text. Lossy: one that is lost is made up by the block's event. */
  deltas(input: ThreadFed & { deltas: FedDelta[] }): Promise<void>;
  /** The log holds everything up to `seq`. Owed by the log, at least once. */
  committed(input: ThreadFed & { seq: number }): Promise<void>;
  /** A bot's place only: its app was taken out of Slack here, so its token is not to be used again. Said again it changes nothing. */
  detached(): Promise<void>;
  /** The row, or null for a thread nothing was opened on. */
  state(): Promise<ThreadState | null>;
  /** The city it runs in, or null when not known. Stores nothing. */
  city(): Promise<string | null>;
  /** The session is deleted: all it stores goes, and no later call or continuation writes or sends. Said again it does nothing more. */
  erase(): Promise<void>;
}
