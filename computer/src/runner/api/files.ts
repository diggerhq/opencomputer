// Shared files in the session's log (design 022 5.1): send_file's record, as
// the tap keeps it. A file is `attachment.shared`, appended after the leak
// check and before any upload, once per call (call-records.ts). The event is
// never revised: whether the bytes can be read is the store's row, under the
// attachment's id.

import type { EventDataOf } from '../../api/schema-events.js';
import type { CallRecord, CallRecords } from './call-records.js';

export type SharedData = EventDataOf<'attachment.shared'>;

/** One shared file as the log holds it: its event's id and turn, and what it says. */
export type Shared = CallRecord<'attachment.shared'>;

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

export const fileLog = (sessionId: string, records: CallRecords): FileLog => ({
  sessionId,
  record: (d) => records.record('attachment.shared', d.callId, (subagentId) => ({ ...d, subagentId })),
  find: (callId) => records.find('attachment.shared', callId),
  recent: () => records.recent('attachment.shared'),
  started: (callId) => records.started(callId),
});
