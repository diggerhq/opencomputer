// Shared files in the session's log (design 022 5.1): send_file's record, as
// the tap keeps it. A file is `attachment.shared`, appended after the leak
// check and before any upload, and before the `tool.completed` of its call
// (the append is synchronous; the call completes only after the handler
// returns). The event is never revised: whether the bytes can be read is the
// store's row, under the attachment's id.
//
// Invariants:
// - a call shares at most one file: a retried call finds the event its
//   `callId` recorded, and nothing new is recorded. The events of the log's
//   last turns (a runner restarted under the same journal) are read once, when
//   the tap starts; after that a lookup is memory only, so sharing a file costs
//   one append (022 8);
// - `turnId` and `subagentId` are the call's when the tap saw it start, the
//   running turn's otherwise, null after the turn (a script's file).

import type { EventDataOf } from '../../api/schema-events.js';
import type { JournalEvent } from '../../protocol.js';

/** Turns of the log searched for a retried call's file. */
const RETRY_TURNS = 2;
/** Events per read of the log, when the tap starts. */
const PAGE = 10_000;

export interface FilesHost {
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

export type SharedData = EventDataOf<'attachment.shared'>;

/** One shared file as the log holds it: its event's id and turn, and what it says. */
export interface Shared {
  eventId: string;
  turnId: string | null;
  data: SharedData;
}

export interface FileLog {
  readonly sessionId: string;
  /** Appends `attachment.shared`; undefined when the log refused it. */
  record(d: Omit<SharedData, 'subagentId'>): Shared | undefined;
  find(callId: string): Shared | undefined;
  /** The files of the log's last turns, as read when the tap started (the re-drive's view of the log). */
  recent(): Shared[];
  /** Whether the tap saw `callId` start before its handler ran (work 150's measure). */
  started(callId: string): boolean;
}

const sharedOf = (e: JournalEvent | undefined): Shared | undefined =>
  e?.type === 'attachment.shared' ? { eventId: e.id, turnId: e.turnId ?? null, data: e.data as SharedData } : undefined;

export class Files implements FileLog {
  private byCall = new Map<string, Shared>();
  private tail: Shared[] = [];

  constructor(
    readonly sessionId: string,
    private h: FilesHost,
  ) {
    // Paged: a turn can hold more events than one read returns.
    for (let after = h.tailAfter(RETRY_TURNS); ; ) {
      const page = h.read(after, PAGE);
      for (const e of page) {
        const s = sharedOf(e);
        if (!s) continue;
        this.tail.push(s);
        if (s.data.callId) this.byCall.set(s.data.callId, s);
      }
      if (page.length < PAGE) break;
      after = page[page.length - 1].seq;
    }
  }

  record(d: Omit<SharedData, 'subagentId'>): Shared | undefined {
    const call = d.callId ? this.h.callOf(d.callId) : undefined;
    const s = sharedOf(this.h.append('attachment.shared', { ...d, subagentId: call?.subagentId ?? null }, call?.turnId ?? this.h.turnId()));
    if (s?.data.callId) this.byCall.set(s.data.callId, s);
    return s;
  }

  find(callId: string): Shared | undefined {
    return this.byCall.get(callId);
  }

  recent(): Shared[] {
    return this.tail;
  }

  started(callId: string): boolean {
    return !!this.h.callOf(callId);
  }
}
