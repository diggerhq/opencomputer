// The session API's objects as a client sees them (services/managed-agents/src/api-objects/objects.ts).
// Part of the wire contract of tracks and threads (spec section 42.1); no runtime code here.

export type SessionStatus = "starting" | "running" | "waiting" | "idle" | "suspended";
export type IfBusy = "queue" | "steer" | "interrupt";
export type AskKind = "approval" | "question" | "secret" | "connection";
export type AskStatus = "open" | "answered" | "dismissed" | "declined" | "interrupted";

export interface Actor {
  id: string;
  name: string | null;
  via: string;
  client: string | null;
}

export interface Person {
  id: string;
  name: string;
  email: string | null;
}

export interface Origin {
  type: string;
  client: string | null;
  slack: { teamId: string | null; channelId: string; channelName: string | null; threadTs: string | null; url: string | null } | null;
}

/** A surface connected to a session (design 022 3.1): `kind` is open; readers ignore kinds they do not know. */
export interface SessionSurface {
  id: string;
  kind: "app" | "slack" | "opc" | "api" | (string & {});
  /** `slack`: the thread, for kind `slack`. `client`: the API key's id, for kind `api`. */
  link: { slack: { team: string; channel: string; ts: string } | null; client: string | null };
  /** When it was connected. */
  since: string;
}

export interface TurnError {
  code: string;
  message: string;
  [field: string]: unknown;
}

/**
 * What caused a turn (design 026 5.7): a `person`, their answer to one need from its card (`answer:nd_…`), a tell from a thread (`agent:cs_…`), the platform's digest of a
 * child thread (`report:cs_…`), a run of a schedule (`run:run_…`), or a rule of the platform (`platform:<rule>`).
 */
export type TurnCause = "person" | `answer:${string}` | `agent:${string}` | `report:${string}` | `run:${string}` | `platform:${string}`;

export interface TurnSummary {
  id: string;
  /** Absent on a turn from before causes were stored. Also in the data of `turn.started`. */
  cause?: TurnCause;
  /** No person was in it and it ended with nothing to say: `text` is not news to anyone. */
  silent?: true;
  status: "completed" | "failed" | "cancelled";
  endedAt: string;
  text: string | null;
  error: TurnError | null;
  reason: string | null;
  forced: boolean | null;
}

/** A subagent the session's agent launched (Claude Code's Task tool, Codex's agents). Background ones outlive their turn. */
export interface Subagent {
  id: string;
  sessionId: string;
  /** The turn that launched it. */
  turnId: string;
  /** The tool call that launched it; null when the harness does not say. */
  callId: string | null;
  /** Its description. */
  name: string;
  agentType: string | null;
  background: boolean;
  status: "running" | "completed" | "failed" | "stopped" | (string & {});
  /** What it is doing now; null once ended or before it reports. */
  activity: string | null;
  toolCalls: number;
  tokens: number;
  createdAt: string;
  endedAt: string | null;
  durationMs: number | null;
  /** Its final answer: null until it ends; inline up to 8 KiB (`resultTruncated`). */
  result: string | null;
  resultTruncated: boolean;
  error: { code: string; message: string } | null;
  stoppedBy: unknown;
}

export interface Ask {
  id: string;
  sessionId: string;
  turnId: string;
  kind: AskKind;
  status: AskStatus;
  createdAt: string;
  closedAt: string | null;
  closedBy: Actor | null;
  answer: unknown;
  /** `{ toolName, title, command?, … }` for an approval. */
  approval: Record<string, unknown> | null;
  /** `{ questions: [{ id, header, text, options: [{ label, description? }], multiSelect? }] }`. */
  question: Record<string, unknown> | null;
  secret: Record<string, unknown> | null;
  /** `{ service, reason }` for a connection ask (work 080): answered by granting one, not over the API. */
  connection?: ConnectionAsk | null;
}

export interface ConnectionAsk {
  service: string;
  reason: string;
}

/** `GET /sessions/{id}/connections/{service}`: the caller's connections they may grant this thread. */
export interface ConnectionOptions {
  service: string;
  /** Display name, e.g. `Gmail`. */
  name: string;
  /** `user` (all the caller's threads) only for the thread's owner. */
  scopes: Array<"session" | "user">;
  connections: Array<{ id: string; label: string; displayName?: string }>;
}

export type Answer =
  | { decision: "allow" | "deny" | "always"; message?: string }
  | { answers: { questionId: string; choices: string[]; text: string | null }[] };

/**
 * A file on a message or shared by the agent (work 126, design 022 7.1): metadata only; the bytes are read by the
 * signed URL of `GET …/attachments/{id}/url`, once the store's row is readable.
 */
export interface AttachmentRef {
  id: string;
  name: string;
  /** `application/octet-stream` when not known. */
  mimetype: string;
  /** null only for a person's Slack file whose size Slack does not give. */
  bytes: number | null;
  /** Where a person's file came from (a Slack permalink); null otherwise. Absent on events recorded before it. */
  external?: { surfaceId: string; url: string } | null;
}

export type AttachmentState = "uploading" | "ready" | "attached" | "failed" | "deleted";

/** The server's `Attachment` object (`GET` and `PUT /sessions/{sid}/attachments/{id}`, `POST …/complete`, `POST …/fail`). */
export interface Attachment {
  id: string;
  name: string;
  mimetype: string;
  bytes: number;
  sessionId: string;
  by: Actor;
  /** The person a Slack file came from, as the server sends `by` (`user:usr_…`, `user:slack:<team>:<user>`, `agent:cs_…`); null when they cannot be named; otherwise the same as `by`. */
  author: string | null;
  /** Where a person's file came from (a Slack permalink); null otherwise. */
  external: { surfaceId: string; url: string } | null;
  state: AttachmentState;
  /** Why a `failed` row could not be stored; null in every other state. */
  note: string | null;
  etag: string | null;
  createdAt: string;
  /** `eventId`: the `attachment.shared` or `message.received` that carries the file; null for a file attached in the composer. */
  attachedTo: { turnId: string | null; messageId?: string | null; eventId: string | null } | null;
}

/** A card the agent posted (design 022 5.2): a json-render spec from the catalog, and the card as text for a reader that does not draw it. */
export interface Card {
  id: string;
  /** The catalog version the spec was written against. */
  catalog: string;
  spec: unknown;
  fallback: string;
  callId: string | null;
  subagentId: string | null;
}

/** `data` of `attachment.shared`: the agent sent a file (design 022 5.1). Whether its bytes can be read is the store's row. */
export interface AttachmentShared {
  attachment: AttachmentRef;
  caption: string | null;
  title: string | null;
  alt: string | null;
  callId: string | null;
  subagentId: string | null;
}

/** `data` of `card.posted` (design 022 5.2). */
export interface CardPosted {
  card: Card;
}

export interface ApiEvent {
  id: string;
  seq: number;
  createdAt: string;
  sessionId: string;
  turnId: string | null;
  type: string;
  actor: Actor | null;
  data: unknown;
}

/**
 * Who may use a session (docs/api/sessions.mdx#access): `owner` only its owner, `org` every member,
 * `people` the owner and the listed members (`usr_…`). A Slack session reads `owner`.
 */
export interface SessionAccess {
  mode: "owner" | "org" | "people";
  people: string[];
}

/** `access` of a create or `PATCH /sessions/{id}`: `people` as member ids, WorkOS user ids or emails. */
export interface AccessInput {
  mode: SessionAccess["mode"];
  people?: string[];
}

export interface Session {
  id: string;
  title: string;
  status: SessionStatus;
  archived: boolean;
  aside?: boolean;
  access?: SessionAccess;
  /** Whether the caller may change `access`: its owner, someone in `people`, or an admin. Not on a feed row. */
  canManageAccess?: boolean;
  owner: Person;
  origin: Origin;
  /** The surfaces connected to it, oldest first; `app` is always one. Absent from a computer's own answer. */
  surfaces?: SessionSurface[];
  settings: { model: string | null; effort: string | null; mode: string; speed: string | null };
  metadata: Record<string, string>;
  activeTurnId: string | null;
  queued: unknown[];
  asks: Ask[];
  /** The running subagents, oldest first. */
  subagents: Subagent[];
  lastTurn: TurnSummary | null;
  lastText: string | null;
  context: { usedTokens: number | null; windowTokens: number | null };
  lastSeq: number;
  logEpoch: number;
  epochStartSeq: number;
  createdAt: string;
  lastActiveAt: string;
  syncedAt: string | null;
  urls: { dashboard: string | null };
  /** The session it is under; null at the top level. Absent from a computer's own answer and on a feed row, where it is `parentSession`. */
  parent?: string | null;
  /** The schedule run it was started for; null for any other. Absent from a computer's own answer and on a feed row, where it is `runOf`. */
  run?: RunOf | null;
  /** A bot: a top-level session that does not end. Absent from a computer's own answer. */
  bot?: boolean;
  /** The key of the conversation with a bot it is (`client.bots`), its `parent`; null for any other. Absent from a computer's own answer. */
  conversation?: string | null;
}

export interface RunOf {
  scheduleId: string;
  runId: string;
}

/**
 * When a schedule runs: once at `at`; at each instant a five-field `cron` names in `timezone`; or once when a pull
 * request of its session is merged or closed (`event`), which is read here and not set.
 */
export type ScheduleWhen =
  | { type: "at"; at: string }
  | { type: "cron"; cron: string; timezone: string }
  | { type: "event"; event: "pull_request.merged" | "pull_request.closed"; resultId: string };

/** `session`: each run is a new session under the schedule's. `turn`: each run is a turn in the schedule's own session. */
export interface ScheduleAction {
  type: "session" | "turn";
}

export type ScheduleStatus = "active" | "paused" | "ended";
export type ScheduleRunStatus = "pending" | "running" | "quiet" | "reported" | "failed" | "skipped" | "missed";

/** One run of a schedule. `quiet`: it had nothing to say. `skipped`, `missed`: it never started. */
export interface ScheduleRun {
  id: string;
  scheduleId: string;
  /** The schedule's session; the run's own is `started.sessionId`. */
  sessionId: string;
  status: ScheduleRunStatus;
  error: { code: string; message: string } | null;
  /** What it started; null when nothing was. `sessionId` is null once that session is deleted. */
  started: { sessionId: string | null; turnId: string } | null;
  /** The instant it was for; null for one asked for by hand, or an event's. */
  scheduledAt: string | null;
  /** Asked for by hand (`schedules.runs.create`). */
  manual: boolean;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

/** A schedule of a session: an instruction, and when to run it. `id` is `sch_…`. */
export interface Schedule {
  id: string;
  sessionId: string;
  when: ScheduleWhen;
  action: ScheduleAction;
  /** The instruction, word for word. */
  input: string;
  /** Whether a run starts while the one before still runs. */
  overlap: "skip" | "allow";
  /** It does not run at or after this. */
  endsAt: string | null;
  status: ScheduleStatus;
  /** Who paused or ended it. */
  statusBy: Actor | null;
  /** Why, when it was not a person or an agent that did. */
  statusReason: "failures" | "unattended" | "owner_gone" | "done" | "fired" | "passed" | "undone" | (string & {}) | null;
  /** Null when it is not active, and for `event`. */
  nextAt: string | null;
  /** The last that was to run, not one skipped or missed. */
  lastRun: ScheduleRun | null;
  createdBy: Actor;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}
