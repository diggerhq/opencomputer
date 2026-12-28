// The Computer's streaming session API (work 084) as this machine's processes pass it to each other. protocol.ts re-exports
// everything here. The gateway's side of it (`start`, `api`, `journal`, `delta`, …) is contracts/host/frames.ts.
//
//   relay   ⇄ host    WireToHost / HostToWire over $HOST_RUN/wire.sock (host/wire-link.ts)
//   relay, host ⇄ writer   ApiClientFrame / ApiWriterFrame over <runner id>.api.sock (the session's
//                     writer: its runner, or the host's session-writer when none runs)
//
// Invariants:
// - Bodies (`params`, `input`, `result`, `event.data`) are opaque here: the public API's shapes are defined once in
//   src/api/schema.ts and published as schema/computer-api.v1.json, `input` is contracts/host/input.ts.
// - An operation is named by its WebSocket method (`turns.send`, …); its HTTP route is the same
//   operation, so one idempotency key covers both.
// - Ids: sessions `cs_…` (src/session-ids.ts); members are `usr_…`.

/** Who acted, as every event and write carries it (API `Actor`). */
export interface ApiActor {
  /** `usr_…` for a person; a key's or the system's id otherwise. */
  id: string;
  name: string | null;
  /** `slack` | `opc` | `dashboard` | `api` | `system`; open. */
  via: string;
  /** The client and version, e.g. `opc/0.1.0`; null when unknown. */
  client: string | null;
}

/** An API error body: `code` is one of errors.mdx's codes (open), `status` its HTTP status. */
export interface ApiError {
  code: string;
  message: string;
  status: number;
  retryable?: boolean;
  /** Code-specific fields (`retryAfterMs`, `ask`, `session`, `field`, `reason`, …). */
  [field: string]: unknown;
}

/** One journal event in the public envelope (API `Event`); `data` per its `type`. */
export interface JournalEvent {
  /** `ev_…`, unique per session. */
  id: string;
  seq: number;
  /** ISO time. */
  createdAt: string;
  sessionId: string;
  turnId: string | null;
  type: string;
  actor: ApiActor | null;
  data: unknown;
}

/** A transient delta (API `Delta`): never journaled, never replayed after its record completes. */
export interface JournalDelta {
  type: string;
  sessionId: string;
  turnId: string | null;
  data: unknown;
  /**
   * When the runner made it (epoch ms; design 022, 8.2): the oldest text it carries, after merging. Absent on a
   * catch-up or a block's text so far, which are not new text.
   */
  at?: number;
}

/** Who may attach to a session (pushed by the gateway, forwarded to the relay). */
export interface SessionAccess {
  sessionId: string;
  /** `usr_…` of the owner; may always attach and open terminals. */
  owner: string;
  /** Others who may attach (read and write); null: every member of the organization. */
  members: string[] | null;
  /**
   * The organization's admins (`usr_…`). Unused for access: owner first, an admin attaches by `members` like anyone
   * and opens no terminal by role (`mayOpenTerminal`). Blue no longer sends it.
   */
  admins?: string[];
}

/**
 * A message's attachment as every client and the runner see it (work 126): metadata only, from Org's row at reserve,
 * never the bytes. The runner asks `GET /sessions/{sid}/attachments/{id}/url` with the session's own credential
 * and fetches the bytes from the signed URL it answers, with none (runner/attachments.ts).
 */
export interface ApiAttachment {
  /** `at_…`, client-made. */
  id: string;
  /** The uploader's name for it: never a path (the runner saves it as `<id>-<basename>`). */
  name: string;
  mimetype: string;
  bytes: number;
}

/** API session status (API `Session.status`). */
export type ApiSessionStatus = 'starting' | 'running' | 'waiting' | 'idle' | 'suspended';

/** A `subagent.progress` delta's values (schema-events.ts). */
export interface SubagentProgress {
  subagentId: string;
  activity: string | null;
  toolCalls: number;
  tokens: number;
}

// ---------------------------------------------------------------- relay ⇄ host (wire-link.ts)

/** Sent by the relay on $HOST_RUN/wire.sock, one JSON object per line. Calls carry `id`; the host answers `result`. */
export type WireToHost =
  | { t: 'hello'; version: string }
  /** Where the session's writer listens; `result: WhereResult`, or `session_not_found`. */
  | { t: 'where'; id: string; sessionId: string }
  /** `result: { terminalId, socket, channel? }`; bytes then flow on `socket` (a PTY, raw both ways). */
  | { t: 'terminal.open'; id: string; sessionId: string; member: string; cols: number; rows: number;
      command?: string; tty: boolean; term?: string }
  | { t: 'terminal.resize'; id: string; terminalId: string; cols: number; rows: number }
  | { t: 'terminal.eof'; id: string; terminalId: string }
  /** Also sent for every terminal of a closing connection (SIGHUP, SIGKILL after 5 s). */
  | { t: 'terminal.close'; id: string; terminalId: string }
  /**
   * `/files`: `result: { socket }`, a one-shot unix socket. `put`: the relay streams the archive into it and half-closes;
   * `get`: the host streams the archive (or one file with `file`) out of it. The outcome follows as `files.done`.
   */
  | { t: 'files.put'; id: string; sessionId: string; member: string; path: string; format: 'tar' | 'tar+gzip' | 'tar+zstd'; bytes?: number }
  | { t: 'files.get'; id: string; sessionId: string; member: string; path: string; file?: boolean }
  /** One telemetry event (api/wire-events.ts `wire.*`, or an opc `cli.*` event); the host checks it and emits it into its spool. */
  | { t: 'telemetry'; name: string; fields: Record<string, number | string | boolean> };

export interface WhereResult {
  /** The writer's API socket. */
  socket: string;
  /** The socket's per-writer secret, sent first as `hello` (stands in for SO_PEERCRED, which node cannot read). */
  token: string;
  writer: 'runner' | 'host';
  epoch: number;
}

/** Sent by the host to the relay. */
export type HostToWire =
  /** After `hello`, and again when any of it changes: the edge key and every session's access list. */
  | { t: 'welcome'; key: string | null; computer?: string; admins: string[]; access: SessionAccess[] }
  | { t: 'access'; access: SessionAccess }
  | { t: 'admins'; admins: string[] }
  | { t: 'revoked'; keyId: string }
  /** The session's writer changed (runner exited, started): ask `where` again. */
  | { t: 'moved'; sessionId: string }
  | { t: 'terminal.exited'; terminalId: string; exitCode: number | null; signal: string | null }
  | { t: 'files.done'; id: string; result?: unknown; error?: ApiError }
  | { t: 'result'; id: string; result?: unknown; error?: ApiError };

// ---------------------------------------------------------------- client ⇄ writer (<id>.api.sock)

/**
 * Sent to the session's writer by the relay (calls only) or the host's api-bridge. Several calls may be
 * in flight; the writer answers each with `result`, in the order it accepted them. At most one `subscribe` per socket.
 */
export type ApiClientFrame =
  /** First on every connection: the writer's token (WhereResult.token); anything else first, or a wrong token, closes it. */
  | { t: 'hello'; token: string }
  | { t: 'call'; id: string; method: string; params: unknown; actor: ApiActor; member: string;
      idempotencyKey?: string; requestId?: string;
      /** Work 126: the `api` frame's `attachments`, for a `turns.send`. */
      attachments?: ApiAttachment[];
      /** The surface it came from (design 022 3.1). */
      surfaceId?: string;
      /** The gateway's own word on the call, as its `api` frame said it. Absent from the relay's calls, whoever wrote them. */
      input?: unknown }
  /**
   * Replay then live: events with seq > `after` (or the last `tailTurns` turns), then every new one. `result` is
   * api/writer.ts `Attached`; events follow it. `deltas: false` drops deltas.
   */
  | { t: 'subscribe'; id: string; after?: number; tailTurns?: number; deltas: boolean; resume?: boolean; mirror?: boolean }
  /** The subscriber has everything up to `seq`: the writer may drop it from this subscriber's queue. */
  | { t: 'ack'; seq: number };

export type ApiWriterFrame =
  | { t: 'result'; id: string; result?: unknown; error?: ApiError }
  | { t: 'event'; event: JournalEvent }
  | { t: 'delta'; delta: JournalDelta }
  /** The subscription ended: `too_far_behind` (its backlog), `moved` (the writer handed the journal on; ask `where`). */
  | { t: 'detached'; reason: 'too_far_behind' | 'moved' | 'access_lost' };

// ---------------------------------------------------------------- host ⇄ runner (v4)

/** RunnerSpec.api and `claim.api`: what makes a runner its session's writer. Absent: no API (a pre-v4 host). */
/** Work 084: a cold-started runner's RunnerApi with its token, sent once it registers; RUNNER_SPEC carries `token: ''` (argv and the unit's environment are readable). */
export type HostToRunnerV4 = { t: 'api'; api: RunnerApi };

export interface RunnerApi {
  /** The public id (`cs_…`). */
  sessionId: string;
  /** The session's JSONL journal: the runner takes its flock before writing (src/api/journal.ts). */
  journal: string;
  /** Seeds the journal: seq continues at max(local tail, lastSeq) + 1; a higher epoch than the file's truncates past lastSeq. */
  epoch: number;
  lastSeq: number;
  /** Where to listen for ApiClientFrame (`<runner id>.api.sock`), and the token every connection must open with. */
  socket: string;
  token: string;
}
