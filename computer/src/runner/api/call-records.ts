// What the agent's tools show people, by the tool call that showed it (design
// 022 5.1, 5.2): a shared file (files.ts) and a posted card (cards.ts). Each is
// one event, appended before any surface is called and before the
// `tool.completed` of its call (the append is synchronous; the call completes
// only after the handler returns).
//
// Invariants:
// - a call shows at most one thing: a retried call finds the event its
//   `callId` recorded, and nothing new is recorded. The events of the log's
//   last turns (a runner restarted under the same journal) are read once, when
//   the tap starts; after that a lookup is memory only, so showing something
//   costs one append (022 8);
// - `turnId` and `subagentId` are the call's when the tap saw it start, the
//   running turn's otherwise, null after the turn (a script's file).

import type { EventDataOf } from '../../api/schema-events.js';
import type { JournalEvent } from '../../protocol.js';

/** Turns of the log searched for what a retried call recorded. */
const RETRY_TURNS = 2;
/** Events per read of the log, when the tap starts. */
const PAGE = 10_000;

/** The events a call records, and where each keeps its call's id. */
const CALL_ID = {
  'attachment.shared': (d: EventDataOf<'attachment.shared'>) => d.callId,
  'card.posted': (d: EventDataOf<'card.posted'>) => d.card.callId,
};
type Shown = keyof typeof CALL_ID;

export interface CallRecordsHost {
  /** Appends one event and returns it as stored; undefined when the log refused it. */
  append(type: string, data: unknown, turnId: string | null): JournalEvent | undefined;
  /** The turn and subagent of a call the tap has seen start. */
  callOf(callId: string): { turnId: string; subagentId: string | null } | undefined;
  /** The running turn, if any. */
  turnId(): string | null;
  /** The cursor before the log's last `turns` turns. */
  tailAfter(turns: number): number;
  /** Up to `limit` events after `after`, oldest first. */
  read(after: number, limit: number): JournalEvent[];
}

/** One such event as the log holds it: its id and turn, and what it says. */
export interface CallRecord<T extends Shown> {
  eventId: string;
  turnId: string | null;
  data: EventDataOf<T>;
}

const recordOf = <T extends Shown>(e: JournalEvent): CallRecord<T> => ({ eventId: e.id, turnId: e.turnId ?? null, data: e.data as EventDataOf<T> });

export class CallRecords {
  private byCall = new Map<string, JournalEvent>();
  private tail: JournalEvent[] = [];

  constructor(private h: CallRecordsHost) {
    // Paged: a turn can hold more events than one read returns.
    for (let after = h.tailAfter(RETRY_TURNS); ; ) {
      const page = h.read(after, PAGE);
      for (const e of page) if (this.keep(e)) this.tail.push(e);
      if (page.length < PAGE) break;
      after = page[page.length - 1].seq;
    }
  }

  /** Indexes `e` by its call; whether it is an event a call records. */
  private keep(e: JournalEvent): boolean {
    if (!(e.type in CALL_ID)) return false;
    const callId = CALL_ID[e.type as Shown](e.data as never);
    if (callId) this.byCall.set(callId, e);
    return true;
  }

  /** Appends the event `callId` records, its data made with the call's subagent; undefined when the log refused it. */
  record<T extends Shown>(type: T, callId: string | null, data: (subagentId: string | null) => EventDataOf<T>): CallRecord<T> | undefined {
    const call = callId ? this.h.callOf(callId) : undefined;
    const e = this.h.append(type, data(call?.subagentId ?? null), call?.turnId ?? this.h.turnId());
    if (!e) return undefined;
    this.keep(e);
    return recordOf<T>(e);
  }

  find<T extends Shown>(type: T, callId: string): CallRecord<T> | undefined {
    const e = this.byCall.get(callId);
    return e?.type === type ? recordOf<T>(e) : undefined;
  }

  /** The events of `type` in the log's last turns, as read when the tap started. */
  recent<T extends Shown>(type: T): CallRecord<T>[] {
    return this.tail.filter((e) => e.type === type).map((e) => recordOf<T>(e));
  }

  /** Whether the tap saw `callId` start. */
  started(callId: string): boolean {
    return !!this.h.callOf(callId);
  }
}
