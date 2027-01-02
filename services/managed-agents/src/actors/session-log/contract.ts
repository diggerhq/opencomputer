// The SessionLog Durable Object's contract (work 084, spec 36.2): one object per session, named by its
// `cs_` id (`logOf(env, sessionId)`). The Computer DO stores the host's journal into it and drains its
// inbox; every write to a session (Org, the Slack actor, the HTTP API) enters through `accept`; the
// HTTP API and Live read it. Implemented in durable-object.ts. Types only; nothing here runs.

import type { Access, Closed, Principal } from "../../auth/principal.js";
import type { ApiEvent, Ask, LogSummary, Subagent, SubagentProgress, Turn, TurnStatus } from "../../api-objects/objects.js";

export interface SessionLogIdentity {
  sessionId: string;
  organizationId: string;
}

/**
 * What one stored batch cost the log (work 084 instrumentation, Q2): the Computer DO sends it as
 * that batch's `sessionlog.append` event; never per event. Spills after the commit are the log's
 * own `sessionlog.spill` event. Optional: an older log answers without it.
 */
export interface AppendStats {
  /** `store` from its checks to the commit, ms (R2 puts and refold included). */
  storeMs: number;
  /** Events stored (new seqs, or the replaced tail of a new epoch). */
  rows: number;
  /** Resent events at or below the ack, skipped. */
  dupes: number;
  /** Same seq, different id: the writer disagreed with the log. */
  mismatches: number;
  /** UTF-16 length of the stored rows' data (≈ bytes). */
  bytes: number;
  /** Data put to R2 before the commit (too big for a row), with its bytes and the time awaited. */
  syncSpills: number;
  syncSpillBytes: number;
  syncSpillMs: number;
  /** A new epoch replaced the tail and the log refolded; how long the refold took. */
  refolded: boolean;
  refoldMs: number;
  /** Rows marked to spill to R2 after the commit (their own `sessionlog.spill`). */
  spillsDue: number;
  /** The log's SQLite size after the commit. */
  storageBytes: number;
  /**
   * The log's clock (`Date.now()`, epoch ms) when `append` was called here, and when its turn at the write lock
   * began. With the caller's own sent and answered stamps they split the round trip in three; two clocks, so the
   * outer two carry their skew. Stamps only: nothing waits for them.
   */
  enteredAt?: number;
  beganAt?: number;
}

export type AppendResult =
  /** `ack`: the highest seq stored contiguously from 1 (the `journal-ack`). */
  | { ok: true; ack: number; summary: LogSummary; stats?: AppendStats }
  /** The batch's epoch is older than the log's: nothing stored. */
  | { ok: false; reason: "stale_epoch"; logEpoch: number; ack: number }
  /** The batch would leave a gap (its first seq > ack + 1): nothing stored; the host resends from `ack`. */
  | { ok: false; reason: "gap"; logEpoch: number; ack: number };

/**
 * What the `epoch` frame carries (recovery-fix.md): the log's epoch, its first seq, the last seq and
 * every stored event `startSeq..lastSeq` verbatim (blobs inlined), at most EPOCH_TAIL_MAX of them.
 */
export interface EpochTail {
  epoch: number;
  startSeq: number;
  lastSeq: number;
  tail: ApiEvent[];
}

export const EPOCH_TAIL_MAX = 1_000;
/**
 * And at most this many bytes of event `data` (2027-01-02): a tail of EPOCH_TAIL_MAX events with large blobs inlined
 * put the Computer past its isolate's memory limit on each hello, so it restarted, the host said hello again, and so on.
 * Cut like the count cap: the first events of the epoch, at least one, `lastSeq` unchanged (the host takes a short tail).
 */
export const EPOCH_TAIL_MAX_BYTES = 4 * 1024 * 1024;

/** `recover`'s answer: an append's, with the new epoch's tail when it went through. */
export type RecoverResult = { ok: true; ack: number; summary: LogSummary; tail: EpochTail; stats?: AppendStats } | Extract<AppendResult, { ok: false }>;

/**
 * A read refused (besides `reset`): `unavailable` (`minSeq` not reached; answered at once), or `not_found` (the
 * principal may not read the session).
 */
export type LogReadRefusal =
  | { ok: false; error: "not_found" }
  | { ok: false; error: "unavailable"; lastSeq: number; retryAfterMs: number }
  | { ok: false; error: "turn_not_found" | "ask_not_found" | "subagent_not_found" | "invalid_cursor" };

export interface EventsQuery {
  /** An events cursor (spec 37.1). */
  after?: string;
  limit?: number;
  turnId?: string;
  /** Exact types, or a prefix with a trailing `*` (`tool.*`). */
  types?: string[];
  minSeq?: number;
  tailTurns?: number;
  /** The events of one tool call: those whose `data.callId` is it (work 026, 6.4). */
  callId?: string;
  /**
   * Page backward: the events before this, newest page first (each page in seq order). An events cursor, or a
   * bare seq. Not with `after` or `tailTurns`.
   */
  before?: string | number;
  /** Items unfolded: every stored event as stored (deltas included). The read folds nothing either way; it is echoed. */
  raw?: boolean;
}

/** An event whose data could not be read (its R2 blob is gone): it is in the page with `data: null`, and listed here. */
export interface EventGap {
  seq: number;
  reason: "blob_missing";
}

export type EventsPage =
  /**
   * `cursor`: after the last event returned, or the one given when there is none. With `before`, `hasMore` says
   * there are earlier events, and `earlier` is the `before` of the next page back (null at the start).
   */
  | {
      ok: true;
      events: ApiEvent[];
      cursor: string;
      lastSeq: number;
      hasMore: boolean;
      earlierTurns?: Turn[];
      syncedAt: string | null;
      gaps?: EventGap[];
      earlier?: string | null;
      raw?: true;
    }
  | EventsReset
  | LogReadRefusal;

/** Tokens, one turn's or summed (work 026, 7.3): computed on read from `usage.recorded`; never money. */
export interface UsageTokens {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
}

export interface TurnTokens extends UsageTokens {
  turnId: string;
  status: TurnStatus;
  startedAt: string | null;
  endedAt: string | null;
  /** The model its `turn.started` named; null when none did. */
  model: string | null;
}

/** `turns`: the newest `USAGE_MAX_TURNS`, in seq order; `more`: there are older ones (counted in `total`). */
export type UsageResult = { ok: true; usage: { total: UsageTokens & { turns: number }; turns: TurnTokens[]; more: boolean }; lastSeq: number } | LogReadRefusal;

export const USAGE_MAX_TURNS = 200;

export interface TurnsQuery {
  status?: TurnStatus[];
  limit?: number;
  cursor?: string;
  minSeq?: number;
}

export type TurnsPage = { ok: true; turns: Turn[]; nextCursor: string | null; lastSeq: number } | LogReadRefusal;

export interface TurnQuery {
  minSeq?: number;
}

export type TurnResult = { ok: true; turn: Turn; lastSeq: number } | LogReadRefusal;

export interface AsksQuery {
  /** `open` (default) … or `all`. */
  status?: string;
  limit?: number;
  cursor?: string;
  minSeq?: number;
}

export type AsksPage = { ok: true; asks: Ask[]; nextCursor: string | null; lastSeq: number } | LogReadRefusal;
export type AskResult = { ok: true; ask: Ask; lastSeq: number } | LogReadRefusal;

export interface SubagentsQuery {
  /** `running` (default) or `all`. */
  status?: "running" | "all";
  limit?: number;
  cursor?: string;
  minSeq?: number;
}

export type SubagentsPage = { ok: true; subagents: Subagent[]; nextCursor: string | null; lastSeq: number } | LogReadRefusal;
/** One subagent with its whole `result` (`resultTruncated: false`). */
export type SubagentResult = { ok: true; subagent: Subagent; lastSeq: number } | LogReadRefusal;

export interface RecoverInput extends SessionLogIdentity {
  /** The new epoch (the log's + 1); the DO issues it. */
  epoch: number;
  /** ISO time to stamp the recovery events with. */
  at: string;
}

// ------------------------------------------------------------------ SessionLog (36.2)

/** What an inbox entry asks of the session's writer; every write reaches a host this way (spec 36.3). */
export type InboxKind = "turn" | "answer" | "dismiss" | "interrupt" | "settings" | "compact" | "suspend" | "resume" | "cancel" | "stop";
/** What is said to a thread: a message, the answer it waits on, or a compaction. Whom it is closed to is told why. */
export const isMessage = (kind: InboxKind): boolean => kind === "turn" || kind === "answer" || kind === "compact";
/** What puts a thread to work: a message, or going on where it was. The rest stops it or sets it. */
export const putsToWork = (kind: InboxKind): boolean => isMessage(kind) || kind === "resume";
export interface InboxEntry {
  id: string;
  kind: InboxKind;
  body: unknown;
  /** `by` of who sent it (spec 34.1). */
  by: string;
  /** The principal it was accepted from, less its credential: what the host records as the actor. */
  actor: { subject: string; kind: Principal["kind"]; via: Principal["via"]; admin: boolean };
  trace: string | null;
  at: number;
  /** The surface it came from (design 022 3.1); null when no surface sent it (X19), or accepted before surfaces. */
  surfaceId: string | null;
}
export type Inbox = { entries: InboxEntry[]; epoch: number; lastSeq: number };
/** The inbox holds at most this many waiting entries (the host's `QUEUE_MAX`). */
export const INBOX_MAX_WAITING = 20;
export type AcceptResult =
  /** `outcome`: the entry's as `accept` returned (`waiting` unless it waited and the drain was done). */
  | { ok: true; id: string; duplicate: boolean; outcome: EntryOutcome }
  | { ok: false; code: "not_found" | "forbidden" | "idempotency_conflict" | "inbox_full" }
  /** A person's turn to a bot's own thread (design 028 4.1): it goes to their conversation with the bot. */
  | { ok: false; code: "refused"; reason: "use_conversation" }
  /** A message to a published bot that takes none now (design 031 1), whichever of its threads it is for and whoever sends it. */
  | { ok: false; code: "refused"; reason: Closed };
/** A refused entry's error as the host (or the drain) gave it: its HTTP `status` when it has one, and its other fields (`turn`, `feature`, …). */
export type EntryError = { code: string; message: string; status?: number; [field: string]: unknown };
/** `platform`: a published bot's message went to the host on the platform's models. */
export type DeliveredOutcome = { ok: true; result?: unknown; platform?: true } | ({ ok: false } & EntryError);
/** One inbox entry's outcome, whichever drain delivered it (spec 40.2 steps 4 to 6). */
/** `n`: a refused entry's admission, which no other has: the same id taken anew after a dismiss is refused under another. */
export type EntryOutcome = { state: "waiting" } | { state: "delivered"; result: unknown } | { state: "refused"; error: EntryError; n?: number };
/** What SessionLog publishes to Live on `events:<cs_…>` (spec 40.4). */
export type EventPush = { from: string; to: string; events: ApiEvent[] };
/** The events read's answers (spec 37.1): a page with the cursor after its last event, or `reset`. */
export type EventsReset = { ok: false; error: "reset"; cursor: string | null; seq?: number };

/** Every method of SessionLog, grouped by its caller. */
export interface SessionLogRpc {
  // ---------------------------------------------------------------- the Computer: the journal and the drain
  /**
   * Store a journal batch: upsert by seq under `epoch`. An epoch higher than the log's starts a new
   * one at the batch's first seq (`epochStartSeq`), replacing anything stored at or after it.
   */
  append(identity: SessionLogIdentity, epoch: number, events: ApiEvent[]): Promise<AppendResult>;
  /**
   * The writer was lost mid-turn: record, under `epoch`, `tool.failed {settledBy}` for every open call,
   * `turn.failed {error: {code: "runtime_lost"}}` for the running turn (queued turns stay queued and
   * run on the next start), open asks closed `interrupted`, then `runtime.suspended {reason: "lost"}`
   * and `session.status_changed` to `suspended`. Seqs continue at the stored ack + 1; `epochStartSeq`
   * becomes the first of them. A log with nothing open records only the epoch bump (no events) and
   * the suspension. Returns the new summary and ack, and the new epoch's tail for the host's `epoch` frame.
   */
  recover(input: RecoverInput): Promise<RecoverResult>;
  /** The current epoch's tail (the `epoch` frame's body); null for another organization's or session's log. */
  epochTail(identity: SessionLogIdentity): Promise<EpochTail | null>;
  /** Stored evidence for a replaced Slack journal. Never supplied by the connecting host. */
  slackJournal(identity: SessionLogIdentity): Promise<{ teamId: string; channelId: string; threadTs: string; createdAt: number; epoch: number; ack: number } | null>;
  /**
   * The latest `subagent.progress` values (never journaled): kept per running subagent, not
   * persisted past an eviction (a read then shows the started/ended values), ignored for an epoch
   * other than the log's or a subagent that is not running.
   */
  progress(identity: SessionLogIdentity, epoch: number, progress: SubagentProgress[]): Promise<void>;
  /** The entries that are `waiting`, in order. */
  inbox(): Promise<Inbox>;
  delivered(id: string, outcome: DeliveredOutcome): Promise<void>;

  // ---------------------------------------------------------------- every writer (Org, the Slack actor, the HTTP API)
  /** `wait`: the drain is awaited (bounded) and `outcome` is the entry's after it; the API's writes. */
  /**
   * `cause`: why the turn runs (design 026 5.7), kept only from the platform; a person's is `person`, or `answer:<need>` for one need's answer, an agent's `agent:<its session>`.
   * `surfaceId`: the Slack actor only: the thread's surface (design 022 3.1); read only from a principal via `slack`.
   */
  accept(p: Principal, entry: { id: string; kind: InboxKind; body: unknown; trace?: string; cause?: string; surfaceId?: string }, opts?: { wait?: boolean; starts?: boolean }): Promise<AcceptResult>;

  // ---------------------------------------------------------------- Org
  /** Kept only if `access.revision` is newer. */
  setAccess(access: Access): Promise<void>;
  destroy(): Promise<void>;

  // ---------------------------------------------------------------- readers (the HTTP API, Live)
  /**
   * Every read takes the reader's principal last: it answers only one that may read the session (else
   * `not_found`), and never waits (`minSeq` not reached is `unavailable` at once, with `retryAfterMs`).
   */
  summary(minSeq: number | undefined, p: Principal): Promise<{ ok: true; summary: Summary } | LogReadRefusal>;
  events(query: EventsQuery, p: Principal): Promise<EventsPage>;
  turns(query: TurnsQuery, p: Principal): Promise<TurnsPage>;
  turn(turnId: string, query: TurnQuery, p: Principal): Promise<TurnResult>;
  /** Tokens per turn and in total, summed on read (work 026, 7.3). */
  usage(minSeq: number | undefined, p: Principal): Promise<UsageResult>;
  asks(query: AsksQuery, p: Principal): Promise<AsksPage>;
  ask(askId: string, minSeq: number | undefined, p: Principal): Promise<AskResult>;
  /**
   * Subagents (subagents.md): folded from `subagent.started`/`subagent.ended`, with the latest
   * progress (`progress`) merged in for a running one. Running first by createdAt, then ended newest first.
   */
  subagents(query: SubagentsQuery, p: Principal): Promise<SubagentsPage>;
  subagent(subagentId: string, minSeq: number | undefined, p: Principal): Promise<SubagentResult>;
  /** Live: the events cursor of the log's end; null when `p` may not read. */
  watch(p: Principal, until: number): Promise<{ head: string; machine: string } | null>;
}

/** What SessionLog hands Org (spec 35.2): today's summary and four fields. */
export interface Summary extends LogSummary {
  /** Counts changes to this summary; never reused, also across epochs. */
  revision: number;
  /** seq of the newest message.completed, ask.opened, turn.completed or turn.failed; of a turn no person is in, only its end, unless it ended silent (design 028 5.4). */
  lastAgentSeq: number;
  agentTitle: string | null;
  /**
   * The entries that are `waiting` or `refused`. `text` is the first 280 characters of a turn's input; a refused
   * entry's `error` is the host's code and `message` its words for the person (first 280 characters).
   */
  inbox: { id: string; kind: string; by: string; at: string; text: string | null; error: string | null; message?: string | null }[];
}

/** Why a bot's own thread runs a hand-up (design 028 4.2). Only the platform can say it (`causeOf`). */
export const HANDUP_CAUSE = "platform:handup";

/**
 * What became of the messages sent to a session's turns, as its events say: told to the actor of the surface they came
 * from, which shows it on the message there (Slack's 👀). It names a message by its entry's id, and nothing of the surface.
 */
export type MessageProgress =
  /** A turn began. It takes in the messages steered into the turn before it that were not read there. */
  | { is: "began"; turnId: string; seq: number }
  /** Message `id` waits: for its own turn, or for the running one to read it. */
  | { is: "queued"; id: string }
  | { is: "steered"; id: string; messageSeq: number; turnId: string }
  /** The running turn read the steer recorded at this sequence. */
  | { is: "read"; messageSeq: number }
  /** A turn finished, or was cancelled before it began. Its steers no longer wait on it. `refused`: the model's provider refused it before it did anything, or it was to run again and was refused, with that code. `cut`: it failed or was cancelled. */
  | { is: "ended"; turnId: string; refused?: string; cut?: true }
  /** Message `id` was taken back, its answer started no turn, or it was refused, with that code. */
  | { is: "over"; id: string; refused?: string };
