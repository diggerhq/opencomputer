// The Computer API's operations (work 084; opc/docs/api/websocket/methods.mdx
// and http/*.mdx): params and result of every WebSocket method, which are also
// its HTTP route's body/query and response, and the WebSocket notifications.
// The wire has no attach and carries no session events (work 118): clients
// watch sessions through the cloud.
//
// Invariants: params are decoded strictly (unknown fields are refused with
// -32602 / 400 invalid_request naming the field: `decodeParams`); results are
// the shapes clients read. `METHODS` is the one list the relay and the writers
// dispatch on; `WRITES` the ones a read-only connection refuses and an
// idempotency key covers.

import { Schema } from 'effect';
import { Delta, Event } from './schema-events.js';
import {
  ApiError, ApprovalAnswer, Ask, AskId, Bot, BotDoc, BotEvent, BotNeed, BotNeedState, Capabilities, Conversation, Count, IfBusy, QuestionAnswer, Schedule, ScheduleAt, ScheduleCron, ScheduleId, ScheduleRun, ScheduleRunId, Seq, Session, SessionId, Speed, Subagent, SubagentId, TerminalId, Time, Turn, TurnId,
} from './schema-objects.js';

const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255));
/**
 * A message's text. May be empty (work 126): a message can be its attachments alone, which ride beside the params
 * (`CallContext.attachments`), so the schema cannot tell an empty message from one with files; the writer refuses
 * one with neither.
 */
const Input = Schema.String.check(Schema.isMaxLength(100_000));
const Timing = Schema.Struct({ serverUs: Count });
const Metadata = Schema.Record(Schema.String.check(Schema.isMaxLength(40)), Schema.String.check(Schema.isMaxLength(500)));
const sid = { sessionId: SessionId };
const idem = { idempotencyKey: Schema.optionalKey(Key) };

/** Every write's answer when it may start or join a turn. */
export const SendResult = Schema.Struct({
  turn: Turn,
  delivery: Schema.Literals(['started', 'queued', 'steered']),
  duplicate: Schema.Boolean,
  seq: Seq,
  timing: Schema.optionalKey(Timing),
}).annotate({ identifier: 'SendResult' });
export const SessionResult = Schema.Struct({ session: Session, seq: Seq }).annotate({ identifier: 'SessionResult' });
export const AskResult = Schema.Struct({ ask: Ask, seq: Seq }).annotate({ identifier: 'AskResult' });

/** The body of `POST /sessions/{id}/asks/{askId}/answer`: the answer itself. */
export const ApprovalOrQuestion = Schema.Union([ApprovalAnswer, QuestionAnswer]);
/** Work 118, section 40.11: the Slack message a turn's input is, and the Slack button an answer is. Honoured only from the Slack actor (`via: 'slack'`). */
const SlackTurn = Schema.Struct({
  userId: Schema.String,
  ts: Schema.String,
  files: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  mentioned: Schema.optionalKey(Schema.Boolean),
  mentionedInline: Schema.optionalKey(Schema.Boolean),
  context: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  linked: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});
const SlackButton = Schema.Struct({ userId: Schema.String, value: Schema.String });

/** Params and result of every method. Its HTTP route is the row of its name in managed-agents' route table; `socketOnly` ones have none. */
export const METHODS = {
  'sessions.get': { params: Schema.Struct({ ...sid, minSeq: Schema.optionalKey(Seq) }), result: Schema.Struct({ session: Session }) },
  'sessions.update': {
    params: Schema.Struct({
      ...sid, ...idem,
      title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
      model: Schema.optionalKey(Schema.String),
      effort: Schema.optionalKey(Schema.String),
      speed: Schema.optionalKey(Speed),
      mode: Schema.optionalKey(Schema.String),
      archived: Schema.optionalKey(Schema.Boolean),
      metadata: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMaxLength(40)), Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))))),
    }),
    result: SessionResult,
  },
  'sessions.interrupt': { params: Schema.Struct({ ...sid, ...idem, turnId: Schema.optionalKey(TurnId) }), result: SessionResult },
  'sessions.compact': { params: Schema.Struct({ ...sid, ...idem, instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(10_000))) }), result: SendResult },
  'sessions.suspend': { params: Schema.Struct({ ...sid, ...idem, ifIdle: Schema.optionalKey(Schema.Boolean) }), result: SessionResult },
  'sessions.resume': { params: Schema.Struct({ ...sid, ...idem }), result: SessionResult },
  'turns.send': { params: Schema.Struct({ ...sid, ...idem, input: Input, ifBusy: Schema.optionalKey(IfBusy), turnId: Schema.optionalKey(TurnId), slack: Schema.optionalKey(SlackTurn) }), result: SendResult },
  'turns.get': {
    params: Schema.Struct({ ...sid, turnId: TurnId, minSeq: Schema.optionalKey(Seq) }),
    result: Schema.Struct({ turn: Turn }),
  },
  'turns.cancel': { params: Schema.Struct({ ...sid, ...idem, turnId: TurnId }), result: Schema.Struct({ turn: Turn, seq: Seq }) },
  'asks.list': {
    params: Schema.Struct({ ...sid, status: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))), cursor: Schema.optionalKey(Schema.String) }),
    result: Schema.Struct({ asks: Schema.Array(Ask), nextCursor: Schema.NullOr(Schema.String) }),
  },
  'asks.get': { params: Schema.Struct({ ...sid, askId: AskId }), result: Schema.Struct({ ask: Ask }) },
  'asks.answer': {
    params: Schema.Struct({ ...sid, ...idem, askId: AskId, answer: Schema.optionalKey(ApprovalOrQuestion), slack: Schema.optionalKey(SlackButton) }),
    result: AskResult,
  },
  'asks.dismiss': { params: Schema.Struct({ ...sid, ...idem, askId: AskId, message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))) }), result: AskResult },
  'subagents.list': {
    params: Schema.Struct({
      ...sid,
      status: Schema.optionalKey(Schema.Literals(['running', 'all'])),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
      cursor: Schema.optionalKey(Schema.String),
    }),
    result: Schema.Struct({ subagents: Schema.Array(Subagent), nextCursor: Schema.NullOr(Schema.String) }),
  },
  'subagents.get': { params: Schema.Struct({ ...sid, subagentId: SubagentId }), result: Schema.Struct({ subagent: Subagent }) },
  'subagents.stop': {
    params: Schema.Struct({ ...sid, ...idem, subagentId: SubagentId }),
    result: Schema.Struct({ subagent: Subagent, seq: Seq }),
  },
  'events.list': {
    params: Schema.Struct({
      ...sid,
      after: Schema.optionalKey(Seq),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
      tailTurns: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
      turnId: Schema.optionalKey(TurnId),
      types: Schema.optionalKey(Schema.String),
    }),
    result: Schema.Struct({ events: Schema.Array(Event), earlierTurns: Schema.NullOr(Schema.Array(Turn)), lastSeq: Seq, hasMore: Schema.Boolean }),
  },
  'terminals.open': {
    params: Schema.Struct({
      ...sid,
      cols: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
      rows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
      command: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(10_000))),
      tty: Schema.optionalKey(Schema.Boolean),
      term: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    }),
    result: Schema.Struct({ terminal: Schema.Struct({ id: TerminalId, channel: Count, stderrChannel: Schema.NullOr(Count) }) }), socketOnly: true,
  },
  'terminals.resize': {
    params: Schema.Struct({ terminalId: TerminalId, cols: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })), rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })) }),
    result: Schema.Struct({}), socketOnly: true,
  },
  'terminals.eof': { params: Schema.Struct({ terminalId: TerminalId }), result: Schema.Struct({}), socketOnly: true },
  'terminals.close': { params: Schema.Struct({ terminalId: TerminalId }), result: Schema.Struct({}), socketOnly: true },
  ping: { params: Schema.Struct({}), result: Schema.Struct({ timing: Timing }), socketOnly: true },
} as const;

const ScheduleWhenBody = Schema.Union([ScheduleAt, ScheduleCron]);
const ScheduleActionBody = Schema.Struct({ type: Schema.Literals(['session', 'turn']) });
const Instruction = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(10_000));

/** The body of `POST /sessions/{id}/schedules`. `overlap` omitted: `skip`. */
export const CreateScheduleBody = Schema.Struct({
  when: ScheduleWhenBody,
  action: ScheduleActionBody,
  input: Instruction,
  overlap: Schema.optionalKey(Schema.Literals(['skip', 'allow'])),
  endsAt: Schema.optionalKey(Schema.NullOr(Time)),
}).annotate({ identifier: 'CreateScheduleBody' });

/** The body of `PATCH /sessions/{id}/schedules/{scheduleId}`: at least one. `status` `active` resumes: the next slot from now. */
export const UpdateScheduleBody = Schema.Struct({
  when: Schema.optionalKey(ScheduleWhenBody),
  action: Schema.optionalKey(ScheduleActionBody),
  input: Schema.optionalKey(Instruction),
  overlap: Schema.optionalKey(Schema.Literals(['skip', 'allow'])),
  endsAt: Schema.optionalKey(Schema.NullOr(Time)),
  status: Schema.optionalKey(Schema.Literals(['active', 'paused'])),
}).annotate({ identifier: 'UpdateScheduleBody' });

/** A write's op and feed version; `duplicate`: the same `Idempotency-Key` was answered before. */
const written = { opId: Schema.NullOr(Schema.String), version: Count, duplicate: Schema.Boolean };
const page = { limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))), cursor: Schema.optionalKey(Schema.String) };
const scid = { ...sid, scheduleId: ScheduleId };
const ScheduleList = Schema.Struct({ schedules: Schema.Array(Schedule), nextCursor: Schema.NullOr(Schema.String) });
const ScheduleWritten = Schema.Struct({ schedule: Schedule, ...written });
/** `status`: one or more, comma separated. */
const ScheduleFilter = Schema.optionalKey(Schema.String.annotate({ description: 'Of `active`, `paused`, `ended`, comma separated; omitted: not ended' }));

/** `access` in a create or update body: up to 50 `people`, only with mode `people`. */
const AccessBody = Schema.Struct({
  mode: Schema.Literals(['owner', 'org', 'people']),
  people: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320))).check(Schema.isMaxLength(50))),
}).annotate({ identifier: 'AccessBody' });

const botId = { bot: SessionId };
/** `key`: 1 to 128 of `A-Z a-z 0-9 . _ -`, or `me` for the caller's own. */
const conversation = { ...botId, key: Schema.String };
const Words = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000));
const DocText = Schema.String.check(Schema.isMaxLength(200_000));
const botSettings = {
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  speed: Schema.optionalKey(Speed),
  mode: Schema.optionalKey(Schema.String),
  /** Who may use it and its conversations. */
  access: Schema.optionalKey(AccessBody),
};
/** The body of `POST /bots`. */
export const CreateBotBody = Schema.Struct({
  ...botSettings,
  metadata: Schema.optionalKey(Metadata),
  doc: Schema.optionalKey(DocText.annotate({ description: 'What it knows from the start' })),
  from: Schema.optionalKey(SessionId.annotate({ description: 'A top-level session that becomes a bot. Sent alone' })),
}).annotate({ identifier: 'CreateBotBody' });
/** The body of `PATCH /bots/{bot}`: at least one. */
export const UpdateBotBody = Schema.Struct({
  ...botSettings,
  metadata: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMaxLength(40)), Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))))),
}).annotate({ identifier: 'UpdateBotBody' });

/** The operations that are HTTP only: the hosted API answers them, no socket and no runner. */
export const HTTP_METHODS = {
  'schedules.create': { params: Schema.Struct({ ...sid, ...idem, ...CreateScheduleBody.fields }), result: ScheduleWritten },
  'schedules.list': { params: Schema.Struct({ ...sid, ...page, status: ScheduleFilter }), result: ScheduleList },
  'schedules.listAll': { params: Schema.Struct({ ...page, status: ScheduleFilter, owner: Schema.optionalKey(Schema.String) }), result: ScheduleList },
  'schedules.get': { params: Schema.Struct(scid), result: Schema.Struct({ schedule: Schedule }) },
  'schedules.update': { params: Schema.Struct({ ...scid, ...idem, ...UpdateScheduleBody.fields }), result: ScheduleWritten },
  'schedules.end': { params: Schema.Struct({ ...scid, ...idem }), result: ScheduleWritten },
  'schedules.runs.create': { params: Schema.Struct({ ...scid, ...idem }), result: Schema.Struct({ run: ScheduleRun, ...written }) },
  'schedules.runs.list': {
    params: Schema.Struct({ ...scid, ...page, status: Schema.optionalKey(Schema.String.annotate({ description: 'Of a run\'s statuses, comma separated; omitted: all' })) }),
    result: Schema.Struct({ runs: Schema.Array(ScheduleRun), nextCursor: Schema.NullOr(Schema.String) }),
  },
  'bots.create': { params: Schema.Struct({ ...idem, ...CreateBotBody.fields }), result: Bot },
  'bots.list': { params: Schema.Struct({ ...page, archived: Schema.optionalKey(Schema.Literals(['true', 'false', 'all']).annotate({ description: 'Ended ones: `false` leaves them out (default), `true` gives only them' })) }), result: Schema.Struct({ bots: Schema.Array(Bot), nextCursor: Schema.NullOr(Schema.String) }) },
  'bots.get': { params: Schema.Struct(botId), result: Bot },
  'bots.update': { params: Schema.Struct({ ...botId, ...idem, ...UpdateBotBody.fields }), result: Bot },
  'bots.delete': { params: Schema.Struct({ ...botId, ...idem }), result: Schema.Null },
  'bots.messages.send': {
    params: Schema.Struct({ ...conversation, ...idem, text: Words }),
    result: Schema.Struct({ conversation: Schema.String, sessionId: SessionId, messageId: TurnId, cursor: Schema.String }),
  },
  'bots.conversations.list': { params: Schema.Struct({ ...botId, ...page }), result: Schema.Struct({ conversations: Schema.Array(Conversation), nextCursor: Schema.NullOr(Schema.String) }) },
  'bots.conversations.get': { params: Schema.Struct(conversation), result: Conversation },
  'bots.conversations.put': { params: Schema.Struct({ ...conversation, ...idem }), result: Conversation },
  'bots.events': {
    params: Schema.Struct({
      ...botId,
      after: Schema.optionalKey(Schema.String.annotate({ description: 'What came since this cursor, oldest first; omitted: from the start' })),
      before: Schema.optionalKey(Schema.String.annotate({ description: 'Newest first, from the event at this cursor and including it, or `latest`, from the end. Not with `after`' })),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })).annotate({ description: 'Default 100' })),
      conversation: Schema.optionalKey(Schema.String.annotate({ description: 'Only of the conversation with this key' })),
      types: Schema.optionalKey(Schema.String.annotate({ description: 'Event types, comma separated, at most 20, each whole or a beginning and `*`' })),
    }),
    result: Schema.Struct({ events: Schema.Array(BotEvent), cursor: Schema.String, hasMore: Schema.Boolean }),
  },
  'bots.needs.list': { params: Schema.Struct({ ...botId, conversation: Schema.optionalKey(Schema.String) }), result: Schema.Struct({ needs: Schema.Array(BotNeed) }) },
  'bots.needs.answer': {
    params: Schema.Struct({ ...botId, need: Schema.String, ...idem, option: Schema.optionalKey(Count), text: Schema.optionalKey(Words) }),
    result: Schema.Struct({ state: BotNeedState, turnId: Schema.optionalKey(TurnId) }),
  },
  'bots.doc.get': { params: Schema.Struct(botId), result: BotDoc },
  'bots.doc.put': { params: Schema.Struct({ ...botId, ...idem, text: DocText, baseRev: Count }), result: Schema.Struct({ rev: Count }) },
  'bots.tell': { params: Schema.Struct({ ...botId, ...idem, text: Words }), result: Schema.Struct({ turnId: TurnId }) },
  'schedules.runs.get': { params: Schema.Struct({ ...scid, runId: ScheduleRunId }), result: Schema.Struct({ run: ScheduleRun }) },
} as const;

export type Method = keyof typeof METHODS;
export type ParamsOf<M extends Method> = (typeof METHODS)[M]['params']['Type'];
export type ResultOf<M extends Method> = (typeof METHODS)[M]['result']['Type'];

/** Methods that change a session: refused on a read-only connection, keyed for idempotency. */
export const WRITES: ReadonlySet<Method> = new Set<Method>([
  'sessions.update', 'sessions.interrupt', 'sessions.compact', 'sessions.suspend', 'sessions.resume',
  'turns.send', 'turns.cancel', 'asks.answer', 'asks.dismiss', 'subagents.stop', 'terminals.open',
]);

/** Methods a session's writer answers (the rest are the relay's own). */
export const WRITER_METHODS: ReadonlySet<Method> = new Set<Method>([
  'sessions.get', 'sessions.update', 'sessions.interrupt', 'sessions.compact', 'sessions.suspend', 'sessions.resume',
  'turns.send', 'turns.get', 'turns.cancel', 'asks.list', 'asks.get', 'asks.answer', 'asks.dismiss', 'events.list',
  'subagents.list', 'subagents.get', 'subagents.stop',
]);

export const isMethod = (m: string): m is Method => Object.hasOwn(METHODS, m);

/** Decode `params` for `method` strictly; on failure the dotted path of the first bad field. */
export function decodeParams<M extends Method>(method: M, params: unknown): { ok: true; value: ParamsOf<M> } | { ok: false; field: string; message: string } {
  const schema = METHODS[method].params as unknown as Schema.Codec<ParamsOf<M>, unknown>;
  try {
    return { ok: true, value: Schema.decodeUnknownSync(schema, { onExcessProperty: 'error' })(params ?? {}) };
  } catch (e) {
    const message = String((e as Error).message ?? e);
    const at = message.match(/at \[([^\]]*)\]/)?.[1] ?? '';
    const field = at.split(',').map((p) => p.trim().replace(/^"|"$/g, '')).filter(Boolean).join('.');
    return { ok: false, field, message: message.split('\n')[0] };
  }
}

// ---------------------------------------------------------------- notifications (server → client)

export const Limits = Schema.Struct({ maxMessageBytes: Count, maxRequestsPerSecond: Count }).annotate({ identifier: 'Limits' });

export const NOTIFICATIONS = {
  ready: Schema.Struct({
    connectionId: Schema.String,
    server: Schema.Struct({ version: Schema.String, region: Schema.NullOr(Schema.String) }),
    protocol: Schema.Struct({ features: Schema.Array(Schema.String) }),
    limits: Limits,
    expiresAt: Schema.NullOr(Schema.String),
    expiresInMs: Schema.NullOr(Count),
  }),
  'terminal.exited': Schema.Struct({ terminalId: TerminalId, exitCode: Schema.NullOr(Schema.Int), signal: Schema.NullOr(Schema.String) }),
} as const;

/** Client → server notifications. */
export const CLIENT_NOTIFICATIONS = {
  /** opc's own measurements (work 084 instrumentation); never answered. The relay checks each event's data against api/cli-telemetry.ts. */
  telemetry: Schema.Struct({
    v: Schema.Literals([1]),
    client: Schema.Struct({
      name: Schema.Literals(['opc']),
      version: Schema.String.check(Schema.isMaxLength(32)),
      os: Schema.optionalKey(Schema.String),
      arch: Schema.optionalKey(Schema.String),
    }),
    events: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        at: Schema.optionalKey(Schema.Number),
        sessionId: Schema.optionalKey(SessionId),
        turnId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
        data: Schema.Record(Schema.String, Schema.Union([Schema.Number, Schema.Boolean, Schema.String])),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
} as const;

/** The body of `POST /sessions` (HTTP only; blue answers it, the host gets `start`). */
export const CreateSessionBody = Schema.Struct({
  id: Schema.optionalKey(SessionId),
  input: Schema.optionalKey(Input),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  speed: Schema.optionalKey(Speed),
  mode: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Metadata),
  /** The thread it is started under; null: none. */
  parent: Schema.optionalKey(Schema.NullOr(SessionId)),
  /** Start it as a bot: a top-level session that does not end. Not with `parent`. */
  bot: Schema.optionalKey(Schema.Boolean),
  /** Who may use it; omitted: the organization's `apiAccessDefault`. `people` as member ids, WorkOS user ids or emails. */
  access: Schema.optionalKey(AccessBody),
}).annotate({ identifier: 'CreateSessionBody' });

/**
 * The body of `PATCH /sessions/{id}` over HTTP: `sessions.update`'s fields, and `access`, which only the hosted
 * API changes ( its owner, someone in `people`, or an organization admin; an admin outside the session changes nothing else).
 */
export const UpdateSessionBody = Schema.Struct({
  title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  speed: Schema.optionalKey(Speed),
  mode: Schema.optionalKey(Schema.String),
  archived: Schema.optionalKey(Schema.Boolean),
  metadata: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMaxLength(40)), Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))))),
  access: Schema.optionalKey(AccessBody),
}).annotate({ identifier: 'UpdateSessionBody' });

/** `GET` and `PATCH /settings`: the organization's API settings. `apiAccessDefault` is the access of sessions created without one. */
export const OrganizationSettings = Schema.Struct({
  apiAccessDefault: Schema.Literals(['owner', 'org']),
}).annotate({ identifier: 'OrganizationSettings' });
