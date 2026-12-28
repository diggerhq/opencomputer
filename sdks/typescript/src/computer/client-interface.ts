// What a caller gives the client and what the client gives back (spec section 42.1).

import type { MutationArgs, MutationName } from "./mutation-table.js";
import type { BotsClient } from "./bot-objects.js";
import type { CreateScheduleBody, CreateSessionBody, FeedFrame, ScheduleChange, ScheduleRunMade, ScheduleRunsQuery, SchedulesQuery, SettingsPatch, UpdateScheduleBody, UploadReply } from "./http-bodies.js";
import type { Answer, ApiEvent, ConnectionOptions, IfBusy, Schedule, ScheduleRun } from "./session-objects.js";
import type { ClientFrame, Delta, ServerFrame } from "./socket-frames.js";

/**
 * One connection to `/live`. `connect()` returns a new one each time; the client calls it again,
 * after the backoff of section 38.3, once a channel reports `closed`. Frames sent before `open`
 * are queued by the channel.
 */
export interface Channel {
  send(frame: ClientFrame): void;
  onFrame(cb: (frame: ServerFrame) => void): void;
  onState(cb: (state: "open" | "closed") => void): void;
  close(): void;
}

/** Named by principal by the caller. Values are JSON. `list` answers in key order. */
export interface Storage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<[key: string, value: unknown][]>;
  /** Several writes at once, where the store has transactions. */
  batch?(ops: ({ put: string; value: unknown } | { delete: string })[]): Promise<void>;
}

/** An attachment of a message not yet sent, from `attach` until its message is accepted. */
export interface PendingAttachment {
  /** `at_…`, made here. */
  id: string;
  sessionId: string;
  name: string;
  mimetype: string;
  bytes: number;
  /**
   * `queued`: waiting for a slot or the network; `failed`: refused by the server, or its upload was
   * cut by a reload (`attachment_lost`): remove it to send.
   */
  state: "queued" | "uploading" | "ready" | "failed";
  /** 0 to 1 while `uploading`; 1 once `ready`. */
  progress: number;
  /** With `failed`: the refusal. */
  error?: { code: string; reason: string };
}

/**
 * A file's bytes on their way to a signed URL (work 126, K3). `fetch` reports no progress, so a
 * browser host does the `PUT` with `XMLHttpRequest`. Sent with exactly these headers and no
 * credential: the URL is its own authority, on whatever host it names. Rejects when the network
 * does; an HTTP error is a reply. `signal` aborts it.
 */
export interface UploadRequest {
  method: "PUT";
  headers: Record<string, string>;
  body: Blob;
  onProgress(sent: number, total: number): void;
  signal: AbortSignal;
}

export interface Signal<T> {
  get(): T;
  subscribe(cb: (value: T) => void): () => void;
}

/** Subscribing starts the stream; the last unsubscribe stops it. What was held is replayed first. */
export interface Stream<T> {
  subscribe(cb: (value: T) => void): () => void;
}

export interface Principal {
  org: string;
  subject: string;
}

export type Pending =
  | { key: string; kind: "mutation"; name: MutationName; args: Record<string, unknown>; at: number }
  | { key: string; kind: "session"; sessionId: string; body: CreateSessionBody & { id: string; turnId?: string }; at: number }
  /** `attachments`: ids the entry waits for before it goes (work 126, D2). */
  | { key: string; kind: "turn"; sessionId: string; turnId: string; input: string; ifBusy?: IfBusy; attachments?: string[]; at: number }
  | { key: string; kind: "answer"; sessionId: string; askId: string; answer: Answer; at: number }
  | { key: string; kind: "dismiss"; sessionId: string; askId: string; at: number }
  | { key: string; kind: "interrupt"; sessionId: string; at: number }
  | { key: string; kind: "settings"; sessionId: string; settings: SettingsPatch; at: number };

/** A write the server refused: its optimistic copy is gone and the person is told (R42). */
export interface Failure {
  entry: Pending;
  code: string;
  reason: string;
  /** With `doc.save`'s `conflict`: the current `rev` and `text`; with `undo`'s `changed`: what a forced reversal would do. */
  detail?: unknown;
}

export class Refused extends Error {
  constructor(
    public code: string,
    public reason: string,
    public detail?: unknown,
  ) {
    super(`${code}: ${reason}`);
    this.name = "Refused";
  }
}

export interface ClientOptions {
  principal: Principal;
  /** `path` is relative to the API's root (`/feed`, `/sessions/…`, `/work/…`); the caller adds the prefix and the credential. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  connect(): Channel;
  storage: Storage;
  /**
   * Sends an attachment's bytes to `url`, an absolute signed URL, without credentials (work 126).
   * Default: the global `fetch`, which reports no progress.
   */
  uploadTo?(url: string, req: UploadRequest): Promise<Response>;
  /**
   * This client reads threads with parents (design 026): it says `things: true` in its `hello` and
   * `things=1` on its reads of `/feed`, `/work/threads` and `/work/search`. Default: false, the rows
   * of tracks and places. A server that does not know of it ignores both.
   */
  things?: boolean;
  /** Keep the end of the last sessions read in `storage` (section 26.3), under `ev/`. Default: memory only. */
  keepEvents?: boolean;
  /** Runs `fn` as the one sender across tabs; a Web Lock in a browser. Default: runs it at once. */
  lock?(name: string, fn: () => Promise<void>): Promise<void>;
  /** Whether the page is shown: Live's clock is measured only then (design 022, 8.2). Default: always. */
  visible?: Signal<boolean>;
  /** For tests. */
  now?(): number;
  random?(): number;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
}

export interface EventsUpdate {
  events: ApiEvent[];
  /** Drop the events held above `seq` (all of them when null) before applying `events`. */
  reset?: { seq: number | null };
  /** Events exist before the first one held: `earlier()` reads them. */
  hasEarlier: boolean;
}

export interface Client {
  /** A `cl_` id, made once and kept in storage. */
  clientId: string;
  status: Signal<"connecting" | "online" | "offline">;
  /**
   * Live's clock against this one, from pings on the open socket (design 022, 8.2; clock.ts): `offset`
   * is Live's time minus this clock's, `rtt` the round trip, ms. Null until a round has a sample.
   */
  clock(): { offset: number; rtt: number } | null;
  /**
   * The cursor and the rows are kept in storage. The first value is the rows held, as a frame with
   * `from: null`; any later frame with `from: null` (a snapshot after `reset`) replaces every row.
   */
  feed(kinds: string[]): Stream<FeedFrame>;
  /**
   * A window on the end of the session's log: its last events, with no gaps. The first value is the
   * whole window, as one update with `reset: { seq: null }`; later ones are the changes to it.
   */
  events(sessionId: string): Stream<EventsUpdate>;
  /**
   * Extends the window back by one page. `events()` tells what it read, and so does the promise: the
   * update, or null when nothing was read. Calls made while one runs share it.
   */
  earlier(sessionId: string): Promise<EventsUpdate | null>;
  /**
   * Reads the window as `events()` does, without following it, so a later `events()` has it at once.
   * Resolves with the window, as the update a first subscriber would get, or null when it could not be read.
   */
  prefetch(sessionId: string): Promise<EventsUpdate | null>;
  /** The window as it is held here, in memory or `storage`, or null. Asks the server nothing. */
  held(sessionId: string): Promise<EventsUpdate | null>;
  deltas(sessionId: string): Stream<Delta>;
  /** `op`: the id of the operation the server wrote for it (what `undo` takes back, a Done's cascade and all), or null when it wrote none; resolves with `settled`. */
  mutate<N extends MutationName>(name: N, args: MutationArgs[N]): { settled: Promise<void>; op: Promise<string | null> };
  createSession(body: CreateSessionBody): { id: string; turnId: string; settled: Promise<void> };
  /** `attachments`: ids from `attach`; the turn waits until every one is `ready` (work 126, D2). */
  send(sessionId: string, input: string, o?: { ifBusy?: IfBusy; attachments?: string[] }): { turnId: string; settled: Promise<void> };
  /**
   * Uploads `file` to the session at once, ahead of its message (work 126). The id can name the
   * session before `createSession` has sent it (D8). The bytes are held in memory until the message
   * is accepted; the limits are the server's, and a file it refuses is `failed` with its reason.
   * `state` follows the upload; `attachments()` lists them all.
   */
  attach(sessionId: string, file: Blob, o?: { name?: string }): { id: string; state: Signal<PendingAttachment> };
  /**
   * Every pending attachment, from storage too: after a reload a `ready` one is still `ready`, and
   * one whose upload was not finished is `failed` (`attachment_lost`).
   */
  attachments(): Signal<PendingAttachment[]>;
  /** Drops a pending attachment: the upload stops, and the server's row is deleted (best effort). */
  removeAttachment(id: string): Promise<void>;
  /**
   * A signed URL of an attachment of a message (`GET …/url`), to show or, with `download`, to save.
   * It is read without credentials and ends after a few minutes; the client keeps it until shortly
   * before, so asking again is free. Throws `Refused`.
   */
  attachmentUrl(sessionId: string, id: string, o?: { download?: boolean }): Promise<string>;
  answer(sessionId: string, askId: string, answer: Answer): { settled: Promise<void> };
  dismiss(sessionId: string, askId: string): { settled: Promise<void> };
  interrupt(sessionId: string): { settled: Promise<void> };
  settings(sessionId: string, settings: SettingsPatch): { settled: Promise<void> };
  /**
   * Puts a secret in the session's sealed store (`PUT /sessions/{id}/secrets/{name}`). Sent at once
   * and never queued, so the value is never stored; throws `Refused` on an error reply.
   */
  setSecret(sessionId: string, name: string, secret: { value: string; file: boolean }): Promise<void>;
  /**
   * Takes back a message the agent has not read yet (`POST /sessions/{id}/turns/{turnId}/cancel`):
   * a queued turn by its id, or a steer by the `turnId` it was sent with. Sent at once, never
   * queued, since a late take-back is worse than none; throws `Refused` (409
   * `turn_not_cancellable` once the agent has read it).
   */
  withdraw(sessionId: string, turnId: string): Promise<void>;
  /**
   * Saves what the caller typed in a box and has not sent (`draft.set`, work 215; `box`: `new` or a thread's id), typed
   * on the draft's revision `base`. Sent at once and never queued: a draft is replaced by the next one, so only the last
   * matters, and it must not hold up the writes in the queue. Resolves with the draft as the server keeps it, which may
   * hold another device's text too; throws `Refused` on an error reply, and the network's error when it is down.
   */
  saveDraft(box: string, text: string, base: number, unsent?: string | null): Promise<{ rev: number; text: string }>;
  /** The caller's connections for `service` they may grant this session (`GET /sessions/{id}/connections/{service}`). */
  connectionOptions(sessionId: string, service: string): Promise<ConnectionOptions>;
  /**
   * Grants one of the caller's connections to this session, or (its owner only) to all their threads
   * (`POST /sessions/{id}/connections/{service}`); throws `Refused` on an error reply.
   */
  grantConnection(sessionId: string, service: string, grant: { connectionId: string; scope: "session" | "user" }): Promise<void>;
  /**
   * Writes a tar archive to `workspace/{name}` (`PUT /sessions/{id}/workspace/archive`), the way
   * `opc push` does; the session's next turn begins with a note that it arrived. Sent at once and
   * never queued, so the bytes are never stored; throws `Refused` on an error reply.
   */
  upload(sessionId: string, name: string, tar: Blob): Promise<UploadReply>;
  /** Bots, the conversations people have with them and their feed (`/bots`). Sent at once and never queued. */
  bots: BotsClient;
  /** The schedules of sessions and their runs (`/sessions/{id}/schedules`). Sent at once and never queued. */
  schedules: SchedulesClient;
  pending(): Signal<Pending[]>;
  failures: Stream<Failure>;
  /** A read that is not a stream (`/work/threads`, `/work/search`, a review, a diff). Throws `Refused` on an error body. */
  read<T>(path: string): Promise<T>;
  /** Resolves when storage has been read: `pending()` and the feed's held rows are then current. */
  ready: Promise<void>;
  /** Stops the socket and the timers; storage is kept. */
  close(): void;
  /** Removes everything this client stored. */
  wipe(): Promise<void>;
}

export interface WriteOptions {
  /** The same key again gets the first reply again, and changes nothing. */
  idempotencyKey?: string;
}

/** Each throws `Refused` on an error reply, with its `code` (`too_frequent`, `schedule_ended`, …). */
export interface SchedulesClient {
  create(sessionId: string, body: CreateScheduleBody, o?: WriteOptions): Promise<ScheduleChange>;
  /** A session's, the next to run first. */
  list(sessionId: string, q?: SchedulesQuery): Promise<{ schedules: Schedule[]; nextCursor: string | null }>;
  /** Of every session the caller may read, or one `owner`'s. */
  listAll(q?: SchedulesQuery & { owner?: string }): Promise<{ schedules: Schedule[]; nextCursor: string | null }>;
  get(sessionId: string, scheduleId: string): Promise<Schedule>;
  update(sessionId: string, scheduleId: string, body: UpdateScheduleBody, o?: WriteOptions): Promise<ScheduleChange>;
  end(sessionId: string, scheduleId: string, o?: WriteOptions): Promise<ScheduleChange>;
  runs: {
    /** Runs it now, beside its times. */
    create(sessionId: string, scheduleId: string, o?: WriteOptions): Promise<ScheduleRunMade>;
    /** Newest first. */
    list(sessionId: string, scheduleId: string, q?: ScheduleRunsQuery): Promise<{ runs: ScheduleRun[]; nextCursor: string | null }>;
    get(sessionId: string, scheduleId: string, runId: string): Promise<ScheduleRun>;
  };
}
