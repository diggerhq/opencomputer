// The Computer API's objects (work 084; opc/docs/api/reference/objects.mdx):
// Session, Turn, TurnSummary, Ask, Actor, Person, Capabilities, Secret, Result,
// and the error body. The source of truth for their shapes: decoded at the
// socket edge, emitted as JSON Schema by scripts/api-schema.mjs.
//
// Invariants: every field is present (`null`, never absent); enums the server
// emits are open (`open(...)`: a string whose known values are listed), enums a
// client sends are closed (literals), and objects accept unknown fields on the
// way out (readers ignore them) while params refuse them (schema-methods.ts).

import { Schema } from 'effect';

/** A string with known values that may gain more (the docs' "enums are open"). */
export const open = <const V extends readonly string[]>(values: V, description?: string) =>
  Schema.String.annotate({ description: `${description ? `${description}. ` : ''}One of ${values.map((v) => `\`${v}\``).join(', ')}; may gain values.`, examples: [values[0]] });

export const Id = (prefix: string, length: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}_[0-9a-hjkmnp-tv-z]{${length}}$`, 'u'))).annotate({
    description: `\`${prefix}_\` + ${length} lowercase Crockford base32`,
  });

export const SessionId = Id('cs', 16).annotate({ identifier: 'SessionId' });
export const TurnId = Id('tn', 12);
export const AskId = Id('ak', 12);
export const TerminalId = Id('tm', 12);
export const SubagentId = Id('sa', 12);
export const EventId = Id('ev', 16);
/** A session's surface (design 022 3.1): derived from the session, the kind and its key, so whoever accepts a message can name it. */
export const SurfaceId = Id('sf', 16);
export const CardId = Id('cd', 16);
/** A schedule on a thread, and one run of it (design 027). */
export const ScheduleId = Id('sch', 16);
export const ScheduleRunId = Id('run', 16);
export const Time = Schema.String.annotate({ description: 'ISO 8601, UTC, milliseconds', format: 'date-time' } as never);
export const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Json = Schema.Unknown.annotate({ description: 'Any JSON value' });
const NullString = Schema.NullOr(Schema.String);

export const Person = Schema.Struct({ id: Schema.String, name: Schema.String, email: NullString }).annotate({ identifier: 'Person' });

export const Actor = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  via: open(['slack', 'opc', 'app', 'api'], '`dashboard`, on events recorded before it was renamed, is the same as `app`'),
  client: NullString,
}).annotate({ identifier: 'Actor' });

/** A turn failure (errors.mdx "Turn failures"). */
export const TurnError = Schema.Struct({
  code: open(['model_rejected', 'insufficient_credits', 'model_unavailable', 'model_stream_failed', 'context_too_long', 'runtime_lost', 'runtime_failed', 'tool_failed', 'agent_failed']),
  message: Schema.String,
  detail: Schema.optionalKey(Schema.String.annotate({ description: "The harness's own word for it (`credits`, `error_max_turns`), or for `runtime_failed` the last word of its process (`exit 137`). For a person to read: the words are the harness's, and may change. Absent when it gave none" })),
}).annotate({ identifier: 'TurnError' });

export const Usage = Schema.Struct({
  inputTokens: Count,
  outputTokens: Count,
  reasoningTokens: Count,
  cachedTokens: Count,
  cacheWriteTokens: Count,
  costUsd: NullString.annotate({ description: 'A decimal string, such as "0.41"; null on the organization\'s own model account' }),
}).annotate({ identifier: 'Usage' });

export const IfBusy = Schema.Literals(['queue', 'steer', 'interrupt']);
/** A session's output speed as a create or update sets it (protocol.ts `Speed`). */
export const Speed = Schema.Literals(['fast', 'standard']);
export const TurnStatus = open(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled']);
export const CancelReason = open(['interrupted', 'withdrawn']);

export const Turn = Schema.Struct({
  id: TurnId,
  sessionId: SessionId,
  status: TurnStatus,
  /** `message`: a person's input; `subagent`: the harness started it on its own when a background subagent ended; `schedule`: a schedule's run. */
  trigger: open(['message', 'subagent', 'schedule']),
  /** Set when `trigger` is `subagent`. */
  subagentId: Schema.NullOr(SubagentId),
  /** The run this turn is, when `trigger` is `schedule`; absent otherwise. */
  runId: Schema.optionalKey(ScheduleRunId),
  ifBusy: open(['queue', 'steer', 'interrupt']),
  input: NullString.annotate({ description: 'null when nothing was sent (`trigger` `subagent`); a schedule\'s instruction when `trigger` is `schedule`' }),
  author: Schema.NullOr(Actor).annotate({ description: 'null when no one sent it: `trigger` is `subagent` or `schedule`' }),
  cause: Schema.optionalKey(Schema.String).annotate({ description: 'What caused it: `person`; `answer:<need>`, a person\'s answer to one need; `agent:<session>`, another thread\'s agent; `report:<session>`, a thread under it that finished or asked; `platform:<what>`; `run:<run>`, a schedule\'s run. Absent when not known; expect others' }),
  steering: Schema.Array(Schema.Struct({ input: Schema.String, author: Actor, createdAt: Time })),
  createdAt: Time,
  startedAt: Schema.NullOr(Time),
  endedAt: Schema.NullOr(Time),
  text: NullString,
  error: Schema.NullOr(TurnError),
  reason: Schema.NullOr(CancelReason),
  forced: Schema.NullOr(Schema.Boolean),
  usage: Schema.NullOr(Usage),
}).annotate({ identifier: 'Turn' });

export const TurnSummary = Schema.Struct({
  id: TurnId,
  cause: Schema.optionalKey(Schema.String).annotate({ description: 'What caused it, as on Turn. Absent when not known' }),
  silent: Schema.optionalKey(Schema.Literal(true)).annotate({ description: 'true when no person was in it and it ended with nothing to say, so `text` is news to nobody; absent otherwise' }),
  status: open(['completed', 'failed', 'cancelled']),
  endedAt: Time,
  text: NullString,
  error: Schema.NullOr(TurnError),
  reason: Schema.NullOr(CancelReason),
  forced: Schema.NullOr(Schema.Boolean),
}).annotate({ identifier: 'TurnSummary' });

export const Approval = Schema.Struct({
  toolName: Schema.String,
  callId: Schema.String,
  input: Json,
  title: Schema.String,
  description: Schema.optionalKey(Schema.String).annotate({ description: 'What the call does, or why it needs approval, in a line; absent when the harness gives neither' }),
  alwaysAllows: NullString,
}).annotate({ identifier: 'Approval' });

export const Question = Schema.Struct({
  callId: Schema.optionalKey(Schema.String).annotate({ description: 'The tool call that asks; absent on an ask from before it was recorded' }),
  questions: Schema.Array(Schema.Struct({
    id: Schema.String,
    header: Schema.String,
    text: Schema.String,
    multiSelect: Schema.Boolean,
    options: Schema.Array(Schema.Struct({ label: Schema.String, description: NullString })),
  })),
}).annotate({ identifier: 'Question' });

export const SecretRequest = Schema.Struct({ name: Schema.String, purpose: Schema.String, file: Schema.Boolean }).annotate({ identifier: 'SecretRequest' });

/** request_connection in a session off Slack (work 080): the service to grant, and what it is for. */
export const ConnectionAsk = Schema.Struct({ service: Schema.String, reason: Schema.String }).annotate({ identifier: 'ConnectionAsk' });

export const ApprovalAnswer = Schema.Struct({
  decision: Schema.Literals(['allow', 'deny', 'always']),
  message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  /** A plan approval only (`approval.toolName` ExitPlanMode), with `allow`: the mode the session continues in, one of Capabilities.modes other than `plan`. */
  mode: Schema.optionalKey(Schema.String),
}).annotate({ identifier: 'ApprovalAnswer' });

export const QuestionAnswer = Schema.Struct({
  answers: Schema.Array(Schema.Struct({ questionId: Schema.String, choices: Schema.Array(Schema.String), text: NullString })),
}).annotate({ identifier: 'QuestionAnswer' });

/** How a message sent while the ask was open closed it: the message, and the seq of its `message.received`. */
export const DeclineAnswer = Schema.Struct({ message: Schema.String, messageSeq: Count }).annotate({ identifier: 'DeclineAnswer' });

export const Ask = Schema.Struct({
  id: AskId,
  sessionId: SessionId,
  turnId: TurnId,
  kind: open(['approval', 'question', 'secret', 'connection']),
  /** Asks never expire. `declined`: a message sent while it was open closed it and reached the agent as instructions (`answer` names it). */
  status: open(['open', 'answered', 'dismissed', 'declined', 'interrupted']),
  createdAt: Time,
  closedAt: Schema.NullOr(Time),
  closedBy: Schema.NullOr(Actor),
  answer: Schema.NullOr(Json).annotate({
    description: 'ApprovalAnswer, QuestionAnswer, `{ scope }` for a secret ask, or DeclineAnswer when status is `declined`',
  }),
  given: Schema.optionalKey(QuestionAnswer).annotate({ description: 'A question ask answered one question at a time: the questions answered while it was open. Once `answer` is set, read that' }),
  approval: Schema.NullOr(Approval),
  question: Schema.NullOr(Question),
  secret: Schema.NullOr(SecretRequest),
  /** A connection ask: closed `answered` once the person grants one (from the app) and the next message reaches the agent. */
  connection: Schema.optionalKey(Schema.NullOr(ConnectionAsk)),
}).annotate({ identifier: 'Ask' });

/**
 * A card the agent posted (design 022 5.2): a json-render spec from the catalog, drawn natively where the catalog is
 * known; `fallback` is the card as text, for every other reader.
 */
export const Card = Schema.Struct({
  id: CardId,
  catalog: Schema.String.annotate({ description: 'The catalog version the spec was written against' }),
  spec: Json.annotate({ description: 'A json-render spec, at most 16 kB' }),
  fallback: Schema.String,
  callId: NullString.annotate({ description: 'The tool call that posted it; null when the harness gives none' }),
  subagentId: Schema.NullOr(SubagentId),
}).annotate({ identifier: 'Card' });

/** A subagent the session's agent launched (Claude Code's Task tool, Codex's agents). Background ones outlive their turn. */
export const Subagent = Schema.Struct({
  id: SubagentId,
  sessionId: SessionId,
  /** The turn that launched it (kept on its events after that turn ended). */
  turnId: TurnId,
  /** The tool call that launched it; null when the harness does not say. */
  callId: NullString,
  /** Its description. */
  name: Schema.String,
  agentType: NullString,
  background: Schema.Boolean,
  status: open(['running', 'completed', 'failed', 'stopped']),
  /** What it is doing now; null once ended or before it reports. */
  activity: NullString,
  toolCalls: Count,
  tokens: Count,
  createdAt: Time,
  endedAt: Schema.NullOr(Time),
  durationMs: Schema.NullOr(Count),
  /** Its final answer: null until it ends; inline up to 8 KiB (`resultTruncated`), in full from `subagents.get`. */
  result: NullString,
  resultTruncated: Schema.Boolean,
  error: Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String })),
  /** `usr_…` of who stopped it; null otherwise. */
  stoppedBy: Schema.NullOr(Actor).annotate({ description: 'who stopped it, when it was stopped through the API' }),
}).annotate({ identifier: 'Subagent' });

/** A subagent as the Result lists it. */
export const SubagentSummary = Schema.Struct({
  id: SubagentId,
  name: Schema.String,
  status: open(['running', 'completed', 'failed', 'stopped']),
  background: Schema.Boolean,
}).annotate({ identifier: 'SubagentSummary' });

export const SessionStatus = open(['starting', 'running', 'waiting', 'idle', 'suspended']);

/** `speed`: `fast` | `standard`, null = fast (a session that never set one). */
export const Settings = Schema.Struct({ model: NullString, effort: NullString, mode: Schema.String, speed: NullString }).annotate({ identifier: 'Settings' });

export const Origin = Schema.Struct({
  type: open(['slack', 'opc', 'app', 'api'], '`dashboard`, on sessions created before it was renamed, is the same as `app`'),
  client: NullString,
  slack: Schema.NullOr(Schema.Struct({ teamId: NullString, channelId: Schema.String, channelName: NullString, threadTs: NullString, url: NullString })),
}).annotate({ identifier: 'Origin' });

/**
 * Who may use a session started from the dashboard, opc or the API: `owner` only its owner, `org` every member of
 * the organization, `people` the owner and the listed members (`usr_…`; the owner is never listed, and `people` is
 * empty in the other modes). A Slack session's people are managed in its thread; the API shows `owner`.
 * Whoever has access drives the session with the owner's secrets and subscription.
 */
export const SessionAccess = Schema.Struct({
  mode: open(['owner', 'org', 'people']),
  people: Schema.Array(Schema.String),
}).annotate({ identifier: 'SessionAccess' });

/**
 * A surface connected to a session: where people read and write it. One per surface, not per kind: one `app`
 * (always present), one `opc`, one per Slack thread and one per API key. Readers ignore kinds they do not know.
 * Connected means bound durably: the session was created from it, it was linked, or a message was written
 * from it. A row is not removed, a deleted Slack thread's included.
 */
export const SessionSurface = Schema.Struct({
  id: SurfaceId,
  kind: open(['app', 'slack', 'opc', 'api']),
  /** `slack`: the thread, for kind `slack`. `client`: the API key's id, for kind `api`. */
  link: Schema.Struct({
    slack: Schema.NullOr(Schema.Struct({ team: Schema.String, channel: Schema.String, ts: Schema.String })),
    client: NullString,
  }),
  /** When it was connected; a session's creation time for a surface connected before surfaces were recorded. */
  since: Time,
}).annotate({ identifier: 'SessionSurface' });

export const Session = Schema.Struct({
  id: SessionId,
  title: Schema.String,
  status: SessionStatus,
  archived: Schema.Boolean,
  /**
   * Set aside by its owner in triage, until something newer needs them. The hosted API's (a column of
   * its session row): it always sends it. Absent means false, as from a computer older than set-aside.
   */
  aside: Schema.optionalKey(Schema.Boolean),
  /** Who may use it. The hosted API's: it always sends it; absent (a computer's own answer) says nothing. */
  access: Schema.optionalKey(SessionAccess),
  /** Whether the caller may change `access`: its owner, someone in `people`, or an organization admin. Sent with `access`. */
  canManageAccess: Schema.optionalKey(Schema.Boolean),
  /** The surfaces connected to it, oldest first; `app` is always one. The hosted API's: it always sends it; absent (a computer's own answer) says nothing. */
  surfaces: Schema.optionalKey(Schema.Array(SessionSurface)),
  /** The thread it is under, or null. The hosted API's: it always sends it; absent (a computer's own answer) says nothing. */
  parent: Schema.optionalKey(Schema.NullOr(SessionId)),
  /** The schedule's run it was started as, or null. Sent as `parent` is. */
  run: Schema.optionalKey(Schema.NullOr(Schema.Struct({ scheduleId: ScheduleId, runId: ScheduleRunId }))),
  bot: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Whether it is a bot: a top-level session that does not end. The API always sends it; absent only from a computer\'s own answer, which does not know' }),
  conversation: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({ description: 'The key of the conversation with a bot it is, its `parent`; null for any other. Sent as `bot` is' }),
  owner: Person,
  origin: Origin,
  settings: Settings,
  metadata: Schema.Record(Schema.String, Schema.String),
  activeTurnId: Schema.NullOr(TurnId),
  queued: Schema.Array(Turn),
  asks: Schema.Array(Ask),
  /** The running subagents, oldest first. `idle` with any here: background work is going on (never idle-suspended). */
  subagents: Schema.Array(Subagent),
  lastTurn: Schema.NullOr(TurnSummary),
  lastText: NullString,
  context: Schema.Struct({ usedTokens: Schema.NullOr(Count), windowTokens: Schema.NullOr(Count) }),
  lastSeq: Seq,
  createdAt: Time,
  lastActiveAt: Time,
  syncedAt: Schema.NullOr(Time),
  urls: Schema.Struct({ dashboard: NullString }),
}).annotate({ identifier: 'Session' });

export const Capabilities = Schema.Struct({
  models: Schema.Array(Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    efforts: Schema.Array(Schema.String),
    contextWindow: Schema.NullOr(Count),
    default: Schema.Boolean,
  })),
  modes: Schema.Array(Schema.String),
  features: Schema.Struct({
    steer: Schema.Boolean,
    compact: Schema.Boolean,
    terminal: Schema.Boolean,
    workspace: Schema.Boolean,
    reasoning: Schema.Boolean,
    subagents: Schema.Boolean,
  }),
}).annotate({ identifier: 'Capabilities' });

export const Secret = Schema.Struct({
  name: Schema.String,
  scope: open(['session', 'me', 'organization']),
  sessionId: Schema.NullOr(SessionId),
  file: Schema.Boolean,
  effective: Schema.NullOr(Schema.Boolean),
  setBy: Actor,
  updatedAt: Time,
}).annotate({ identifier: 'Secret' });

export const Result = Schema.Struct({
  type: Schema.Literal('result'),
  subtype: open(['success', 'error', 'cancelled', 'waiting']),
  isError: Schema.Boolean,
  sessionId: SessionId,
  turnId: TurnId,
  status: open(['completed', 'failed', 'cancelled', 'waiting']),
  result: NullString,
  error: Schema.NullOr(TurnError),
  reason: Schema.NullOr(CancelReason),
  ask: Schema.NullOr(Ask),
  url: Schema.String,
  durationMs: Count,
  usage: Schema.NullOr(Usage),
  /** Subagents the turn launched; background ones may still be `running` when it completes. */
  subagents: Schema.Array(SubagentSummary),
  turn: Turn,
}).annotate({ identifier: 'Result' });

/** Exactly five fields; the timezone is said, never assumed. */
const Cron = Schema.String.annotate({ description: 'A cron expression of exactly five fields' });
const Timezone = Schema.String.annotate({ description: 'An IANA timezone, such as `Europe/London`' });
export const ScheduleAt = Schema.Struct({ type: Schema.Literal('at'), at: Time }).annotate({ identifier: 'ScheduleAt' });
export const ScheduleCron = Schema.Struct({ type: Schema.Literal('cron'), cron: Cron, timezone: Timezone }).annotate({ identifier: 'ScheduleCron' });

/** When a schedule runs. `event` is read here and set in the app; readers ignore types they do not know. */
export const ScheduleWhen = Schema.Union([
  ScheduleAt,
  ScheduleCron,
  Schema.Struct({ type: open(['event']), event: open(['pull_request.merged', 'pull_request.closed']), resultId: Schema.String }),
]).annotate({ identifier: 'ScheduleWhen' });

/** `session`: each run is a new thread under the schedule's. `turn`: each run is a turn in the schedule's own thread. */
export const ScheduleAction = Schema.Struct({ type: open(['session', 'turn']) }).annotate({ identifier: 'ScheduleAction' });

/** One run of a schedule (design 027 8.1). `quiet`: it had nothing to say; `skipped` and `missed` never started. */
export const ScheduleRun = Schema.Struct({
  id: ScheduleRunId,
  scheduleId: ScheduleId,
  /** The schedule's thread; the run's own is `started.sessionId`. */
  sessionId: SessionId,
  status: open(['pending', 'running', 'quiet', 'reported', 'failed', 'skipped', 'missed']),
  error: Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String })),
  /** What it started; null when nothing was. `sessionId` null: that thread was deleted. */
  started: Schema.NullOr(Schema.Struct({ sessionId: Schema.NullOr(SessionId), turnId: TurnId })),
  scheduledAt: Schema.NullOr(Time).annotate({ description: 'The instant it was for; null when asked for by hand, or for an event' }),
  manual: Schema.Boolean,
  createdAt: Time,
  startedAt: Schema.NullOr(Time),
  endedAt: Schema.NullOr(Time),
}).annotate({ identifier: 'ScheduleRun' });

/** A thread's schedule (design 027 8.1): an instruction, when it runs, and what a run is. */
export const Schedule = Schema.Struct({
  id: ScheduleId,
  sessionId: SessionId,
  when: ScheduleWhen,
  action: ScheduleAction,
  /** The instruction, word for word. */
  input: Schema.String,
  /** `skip`: a slot that comes while a run is still going starts nothing. */
  overlap: open(['skip', 'allow']),
  endsAt: Schema.NullOr(Time).annotate({ description: 'No run is started at or after it' }),
  status: open(['active', 'paused', 'ended']),
  statusBy: Schema.NullOr(Actor),
  statusReason: Schema.NullOr(open(['failures', 'unattended', 'owner_gone', 'done', 'fired', 'passed', 'undone'])).annotate({ description: 'Why the platform or a rule paused or ended it; null when a person or an agent did' }),
  nextAt: Schema.NullOr(Time).annotate({ description: 'null when not active, and for an event' }),
  lastRun: Schema.NullOr(ScheduleRun),
  createdBy: Actor,
  createdAt: Time,
  updatedAt: Time,
  endedAt: Schema.NullOr(Time),
}).annotate({ identifier: 'Schedule' });

/** The `error` of every failed response (errors.mdx); code-specific fields beside these. */
export const ApiError = Schema.Struct({
  code: open([
    'invalid_request', 'unsupported_model', 'unsupported_effort', 'unsupported_mode', 'invalid_answer', 'answer_with_secret', 'answer_with_connection',
    'invalid_path', 'invalid_archive', 'invalid_cursor', 'unauthenticated', 'insufficient_credits', 'forbidden',
    'admin_required', 'not_found', 'session_not_found', 'turn_not_found', 'ask_not_found', 'path_not_found',
    'secret_not_found', 'id_conflict', 'idempotency_conflict', 'ask_closed', 'session_busy', 'turn_not_cancellable',
    'queue_full', 'path_exists', 'feature_unavailable', 'computer_not_set_up', 'too_large',
    'upgrade_required', 'rate_limited', 'internal', 'computer_unavailable', 'unavailable', 'terminal_not_found',
    'too_far_behind', 'too_many_terminals', 'subagent_not_found', 'subagent_ended',
    'schedule_not_found', 'run_not_found', 'schedule_ended', 'schedule_limit', 'too_frequent', 'too_deep', 'session_done', 'user_set', 'in_run', 'too_many_runs',
  ]),
  message: Schema.String,
  status: Schema.optionalKey(Schema.Int),
  retryable: Schema.optionalKey(Schema.Boolean),
  requestId: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  retryAfterMs: Schema.optionalKey(Count),
}).annotate({ identifier: 'Error' });

export type Session = typeof Session.Type;
export type Turn = typeof Turn.Type;
export type TurnSummary = typeof TurnSummary.Type;
export type Ask = typeof Ask.Type;
export type Actor = typeof Actor.Type;
export type Capabilities = typeof Capabilities.Type;
export type Usage = typeof Usage.Type;
export type TurnError = typeof TurnError.Type;
export type Result = typeof Result.Type;
export type Subagent = typeof Subagent.Type;

/** Something a bot waits on a person for. `conversation`: where it was raised, or that started the work that raised it. */
export const BotNeedState = Schema.Literals(['open', 'answered', 'withdrawn', 'void']);
export const BotNeed = Schema.Struct({
  id: Schema.String,
  sessionId: SessionId,
  conversation: NullString,
  what: Schema.String,
  // biome-ignore lint/suspicious/noThenProperty: what an option leads to, as a need already says it (NeedOption)
  options: Schema.Array(Schema.Struct({ label: Schema.String, then: Schema.optionalKey(Schema.String) })),
  /** The place in `options` of the one it would pick. */
  recommend: Schema.NullOr(Count),
  holds: NullString,
  state: BotNeedState,
  answer: Schema.NullOr(Schema.Struct({ option: Schema.optionalKey(Count), text: Schema.optionalKey(Schema.String) })),
  createdAt: Time,
}).annotate({ identifier: 'BotNeed' });

/** A bot; `id` is also its session's. `summary`: the first paragraph of what it keeps about itself. `cursor`: the end of its feed. */
export const Bot = Schema.Struct({
  id: SessionId,
  name: NullString,
  summary: NullString,
  doc: Schema.Struct({ rev: Count, at: Schema.NullOr(Time) }),
  settings: Settings,
  access: SessionAccess,
  metadata: Schema.Record(Schema.String, Schema.String),
  cursor: Schema.String,
  createdAt: Time,
  lastActiveAt: Schema.NullOr(Time),
  /** When it was ended; null while it is open. */
  endedAt: Schema.NullOr(Time),
}).annotate({ identifier: 'Bot' });

export const BotUse = Schema.Struct({
  kind: Schema.Literals(['connection', 'repository']),
  /** The connection's id, or the repository's id at GitHub: the same when its name changes. */
  id: Schema.String,
  /** Its name when it was last used. */
  label: Schema.String,
  /** `call`: a request through the connection. `checkout`: a session checked the repository out. `mint`: it was given a GitHub token for it. */
  operation: Schema.Literals(['call', 'checkout', 'mint']),
  first: Time,
  /** May be a few minutes behind. */
  last: Time,
  /** Whether this alone is reason to propose the bot be given it. */
  suggested: Schema.Boolean,
}).annotate({ identifier: 'BotUse' });

export const BotDoc = Schema.Struct({ text: Schema.String, rev: Count, by: NullString, at: Schema.NullOr(Time) }).annotate({ identifier: 'BotDoc' });

export const Conversation = Schema.Struct({
  key: Schema.String,
  botId: SessionId,
  sessionId: SessionId,
  status: SessionStatus,
  /** The open ones. */
  needs: Schema.Array(BotNeed),
  createdAt: Time,
  lastMessageAt: Schema.NullOr(Time),
}).annotate({ identifier: 'Conversation' });

/** One event of a bot's feed. A client skips a `type` it does not know. */
export const BotEvent = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  createdAt: Time,
  conversation: NullString,
  sessionId: SessionId,
  turnId: Schema.NullOr(TurnId),
  seq: Schema.NullOr(Seq),
  /** `user:<id>`, on what a person did. */
  actor: NullString,
  data: Schema.Record(Schema.String, Schema.Unknown),
}).annotate({ identifier: 'BotEvent' });
