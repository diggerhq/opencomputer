// The Computer API's events and deltas (work 084; opc/docs/api/reference/events.mdx):
// the envelope, and `data` for every recorded type and every delta type.
//
// Invariants: `EVENT_DATA` is the one list of recorded types; a type not in it
// is still a valid `Event` (readers treat it as informational), so `Event` is
// the known types plus a catch-all. Every listed data field is present, `null`
// when it does not apply. Deltas are never journaled.

import { Schema } from 'effect';
import { Actor, Ask, AskId, Card, Count, EventId, open, Origin, ScheduleRunId, SessionId, Settings, Subagent, SubagentId, SurfaceId, Time, TurnError, TurnId } from './schema-objects.js';

const NullString = Schema.NullOr(Schema.String);
const Json = Schema.Unknown;
/** `parentCallId` on text and reasoning is always null with Claude Code, which does not stream a subagent's text. */
const Block = { blockId: Schema.String, parentCallId: NullString, text: Schema.String };
/** The subagent a tool call ran inside (its launching call is `parentCallId`); null for the session's own agent. */
const TurnTrigger = open(['message', 'subagent']);
const InSubagent = { subagentId: Schema.NullOr(SubagentId) };

export const FileChange = Schema.Struct({
  path: Schema.String,
  status: open(['added', 'modified', 'deleted']),
  added: Schema.NullOr(Count),
  removed: Schema.NullOr(Count),
}).annotate({ identifier: 'FileChange' });

/**
 * A file on a message or shared by the agent (work 126, design 022 7.1): metadata only; the bytes are at the signed URL
 * `GET /sessions/{id}/attachments/{attachmentId}/url` answers, once the store's row is readable.
 */
export const AttachmentRef = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimetype: Schema.String.annotate({ description: '`application/octet-stream` when not known' }),
  bytes: Schema.NullOr(Count).annotate({ description: "null only for a person's Slack file whose size Slack does not give" }),
  external: Schema.NullOr(Schema.Struct({ surfaceId: SurfaceId, url: Schema.String })).annotate({
    description: "Where a person's file came from (a Slack permalink); null otherwise",
  }),
}).annotate({ identifier: 'AttachmentRef' });

/** `data` of every recorded event type. */
export const EVENT_DATA = {
  'session.created': Schema.Struct({ title: Schema.String, origin: Origin, settings: Settings }),
  'session.status_changed': Schema.Struct({ from: NullString, to: Schema.String }),
  'session.updated': Schema.Struct({ changes: Schema.Record(Schema.String, Schema.Struct({ from: Json, to: Json })) }),
  /**
   * A compaction began inside a turn, which waits for it. It is over at the turn's next `session.compacted`, or, when it
   * failed or was stopped, at the turn's next block or tool call, or its end.
   */
  'session.compaction_started': Schema.Struct({}),
  'session.compacted': Schema.Struct({ beforeTokens: Schema.NullOr(Count), afterTokens: Schema.NullOr(Count), auto: Schema.Boolean }),
  'message.received': Schema.Struct({
    input: Schema.String,
    ifBusy: open(['queue', 'steer', 'interrupt']),
    delivery: open(['started', 'queued', 'steered']),
    interruptedTurnIds: Schema.Array(TurnId),
    /** The open asks a steer declined (each closes `declined`, its answer naming this event's seq); empty otherwise. */
    declinedAskIds: Schema.Array(AskId),
    /** The question ask this message answered, typed as a reply in place of a press (it closes `answered` next). */
    answeredAskId: Schema.optionalKey(AskId),
    /** A steer's own id, when its sender named one (`turns.send`'s `turnId`; the cloud's inbox entry): a redelivery of it is a duplicate. */
    messageId: Schema.optionalKey(TurnId),
    /** The message's attachments (work 126); empty when none. */
    attachments: Schema.Array(AttachmentRef),
    /** The surface it was typed on (design 022 3.1); null when no surface sent it (a wake, a subagent's end, another thread's agent) and before surfaces were recorded. */
    surfaceId: Schema.NullOr(SurfaceId),
    /** False: said in a conversation the agent is in, but not to it (to others there, or naming it on the way). Absent: it speaks to the agent. */
    addressed: Schema.optionalKey(Schema.Boolean),
    /** An indirect mention joins a running turn immediately, unlike a message to others that never names the agent. */
    inlineMention: Schema.optionalKey(Schema.Boolean),
  }),
  /** `trigger` as on the Turn; `subagentId`: the background subagent whose end started the turn (`trigger` `subagent`), else null; `runId`: the schedule's run it is (`trigger` `schedule`), else absent. */
  'turn.queued': Schema.Struct({ position: Count, trigger: TurnTrigger, subagentId: Schema.NullOr(SubagentId), runId: Schema.optionalKey(ScheduleRunId) }),
  /**
   * The agent took the steering message in (the harness consumed it), not when the server received it.
   * `messageSeq`: the seq of that message's `message.received`.
   */
  'turn.steered': Schema.Struct({ messageSeq: Count }),
  /**
   * A steering message taken back before the agent read it (`turns.cancel` naming its `messageId`):
   * it leaves its turn as if never sent. `messageSeq`: the seq of its `message.received`.
   */
  'message.withdrawn': Schema.Struct({ messageSeq: Count, messageId: TurnId }),
  /** `cwd`: the session's working directory, which the turn's paths are shown from; absent on a turn recorded before it. */
  'turn.started': Schema.Struct({ cwd: Schema.optionalKey(Schema.String), model: NullString, effort: NullString, mode: NullString, trigger: TurnTrigger, subagentId: Schema.NullOr(SubagentId), runId: Schema.optionalKey(ScheduleRunId) }),
  'turn.status_changed': Schema.Struct({ from: Schema.String, to: Schema.String }),
  /**
   * `silent`: the agent chose not to reply: nobody is notified, and Slack shows nothing of the turn. `text` may hold what it said on the way.
   * `refused`: the model provider refused the turn before the agent said or did anything, so it ended with no reply and `text` null; absent on every other turn.
   */
  'turn.completed': Schema.Struct({ text: NullString, durationMs: Count, silent: Schema.Boolean, refused: Schema.optionalKey(open(['credits'], 'Why the model provider refused the turn before the agent said or did anything')) }),
  /** `text`, here and on a cancelled turn: what the agent had said when it ended, which people were shown as it came; absent from a runner before it. */
  'turn.failed': Schema.Struct({ error: TurnError, text: Schema.optionalKey(NullString) }),
  'turn.cancelled': Schema.Struct({ reason: open(['interrupted', 'withdrawn']), forced: Schema.Boolean, input: NullString, text: Schema.optionalKey(NullString) }),
  'message.completed': Schema.Struct(Block),
  'reasoning.completed': Schema.Struct({ ...Block, redacted: Schema.Boolean, durationMs: Schema.NullOr(Count) }),
  'tool.started': Schema.Struct({
    ...InSubagent, toolName: Schema.String, callId: Schema.String, parentCallId: NullString, title: Schema.String, input: Json, inputTruncated: Schema.Boolean,
  }),
  'tool.completed': Schema.Struct({
    ...InSubagent, toolName: Schema.String, callId: Schema.String, parentCallId: NullString, title: Schema.String, output: Json, outputTruncated: Schema.Boolean,
    fileChanges: Schema.NullOr(Schema.Array(FileChange)).annotate({ description: 'Deprecated: always null' }),
    durationMs: Schema.NullOr(Count),
  }),
  'tool.failed': Schema.Struct({
    ...InSubagent, toolName: Schema.String, callId: Schema.String, parentCallId: NullString, title: Schema.String, message: Schema.String,
    messageTruncated: Schema.optionalKey(Schema.Boolean.annotate({ description: 'The message was cut at 64 KiB, as tool.completed\'s outputTruncated; absent from a runner before it' })),
    settledBy: NullString.annotate({ description: 'The turn-ending event type that settled a call still open, else null' }),
  }),
  'subagent.started': Schema.Struct({ subagent: Subagent }),
  /** status `completed|failed|stopped`, with `result` (≤ 8 KiB inline) and `error`. */
  'subagent.ended': Schema.Struct({ subagent: Subagent }),
  /** The agent sent a file (design 022 5.1). Recorded before its bytes are stored: whether they can be read is the store's row. */
  'attachment.shared': Schema.Struct({
    ...InSubagent,
    attachment: AttachmentRef,
    caption: NullString.annotate({ description: "Markdown, at most 3,000 characters: the tool's `comment`" }),
    title: NullString,
    alt: NullString.annotate({ description: "The tool's `alt_text`" }),
    callId: NullString.annotate({ description: 'The tool call; null when the harness gives none, and from calvin-send-file' }),
  }),
  /** The agent posted a card (design 022 5.2). */
  'card.posted': Schema.Struct({ card: Card }),
  'ask.opened': Schema.Struct({ ask: Ask }),
  /** A question ask with several questions got an answer to one and stays open: `ask.given` has every answer so far. */
  'ask.updated': Schema.Struct({ ask: Ask }),
  'ask.closed': Schema.Struct({ ask: Ask }),
  /**
   * A surface could not show something of the session's, for good (design 029 S3). `item.id`: the turn whose reply it is,
   * the attachment, the card or the ask; null when the log has none. `code`: the surface's own word for why, null when it
   * gave none.
   */
  'delivery.failed': Schema.Struct({
    surfaceId: SurfaceId,
    item: Schema.Struct({ kind: open(['message', 'file', 'card', 'ask', 'notice']), id: NullString }),
    code: NullString,
    noSurface: Schema.optionalKey(Schema.Literal(true)),
  }),
  'usage.recorded': Schema.Struct({
    model: NullString, inputTokens: Count, outputTokens: Count, reasoningTokens: Count, cachedTokens: Count, cacheWriteTokens: Count,
    costUsd: NullString, firstTokenMs: Schema.NullOr(Count), durationMs: Schema.NullOr(Count), usedTokens: Schema.NullOr(Count), windowTokens: Schema.NullOr(Count),
  }),
  'model.rate_limited': Schema.Struct({ model: NullString, retryAfterMs: Schema.NullOr(Count), attempt: Count }),
  'runtime.starting': Schema.Struct({ phase: open(['computer', 'agent']) }),
  'runtime.connected': Schema.Struct({ warm: Schema.Boolean, resumed: Schema.Boolean, durationMs: Schema.NullOr(Count), machine: Schema.optionalKey(Count) }),
  'runtime.suspended': Schema.Struct({ reason: open(['idle', 'requested', 'lost']) }),
  'files.pushed': Schema.Struct({ path: Schema.String, files: Count, bytes: Count, replaced: Schema.Boolean }),
  'terminal.opened': Schema.Struct({ terminalId: Schema.String, command: NullString }),
  'terminal.closed': Schema.Struct({ terminalId: Schema.String, exitCode: Schema.NullOr(Schema.Int) }),
} as const;

export type EventType = keyof typeof EVENT_DATA;
export type EventDataOf<T extends EventType> = (typeof EVENT_DATA)[T]['Type'];
export const EVENT_TYPES = Object.keys(EVENT_DATA) as EventType[];

/** Types that end a turn: exactly one, last, per turn. */
export const TURN_ENDINGS = ['turn.completed', 'turn.failed', 'turn.cancelled'] as const;

const envelope = {
  id: EventId,
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdAt: Time,
  sessionId: SessionId,
  turnId: Schema.NullOr(TurnId),
  actor: Schema.NullOr(Actor),
};

const known = EVENT_TYPES.map((type) =>
  Schema.Struct({ ...envelope, type: Schema.Literal(type), data: EVENT_DATA[type] }).annotate({ identifier: `Event.${type}` }));

/** A type this version does not know: informational. */
const Unknown = Schema.Struct({ ...envelope, type: Schema.String, data: Schema.Record(Schema.String, Json) }).annotate({ identifier: 'Event.other' });

export const Event = Schema.Union([...known, Unknown]).annotate({ identifier: 'Event' });

/** `data` of every delta type. */
export const DELTA_DATA = {
  /**
   * A model call began to answer; `contextTokens` is what it read, null when the harness says it only at the end. A call
   * still being written (`tool.preparing`) then was broken off with the model call before, and never ran.
   */
  'model.responding': Schema.Struct({ contextTokens: Schema.NullOr(Count) }),
  'message.delta': Schema.Struct(Block),
  /** A reasoning block opened, before its first word; one whose text is withheld has no other delta. */
  'reasoning.started': Schema.Struct({ blockId: Schema.String, parentCallId: NullString }),
  'reasoning.delta': Schema.Struct(Block),
  /**
   * The model is writing a tool call's input (from the call's first streamed byte to `tool.started`), at most 4 a second:
   * `path` and `description` once their strings are complete, `lines` of the content being written (Write, Edit) so far.
   */
  'tool.preparing': Schema.Struct({
    ...InSubagent, callId: Schema.String, toolName: Schema.String, path: NullString, description: NullString, lines: Schema.NullOr(Count),
  }),
  /** Live output of a running call, for harnesses that stream it. Claude Code does not: its output comes with `tool.completed`. */
  'tool.delta': Schema.Struct({ callId: Schema.String, text: Schema.String }),
  /** Compaction began (Claude Code's `status: compacting`); `session.compacted` is its recorded end. */
  'session.compacting': Schema.Struct({}),
  /** Frequent, so not recorded: the latest values fold into the Subagent on every read. */
  'subagent.progress': Schema.Struct({ subagentId: SubagentId, activity: NullString, toolCalls: Count, tokens: Count }),
} as const;
export type DeltaType = keyof typeof DELTA_DATA;

export const Delta = Schema.Union(
  (Object.keys(DELTA_DATA) as DeltaType[]).map((type) =>
    Schema.Struct({ type: Schema.Literal(type), sessionId: SessionId, turnId: Schema.NullOr(TurnId), data: DELTA_DATA[type] }).annotate({ identifier: `Delta.${type}` })),
).annotate({ identifier: 'Delta' });

/** A recorded event as the writer builds it, typed by its `type`. */
export type ApiEvent<T extends EventType = EventType> = {
  [K in T]: { id: string; seq: number; createdAt: string; sessionId: string; turnId: string | null; type: K; actor: typeof Actor.Type | null; data: EventDataOf<K> };
}[T];
export type ApiDelta = typeof Delta.Type;
