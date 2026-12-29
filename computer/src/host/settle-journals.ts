// What the host reads of journals no runner holds: a journal's epoch, and settling them, with what they hold mirrored (split out of api-host.ts for its length).

import { readJournalFile } from '../api/journal.js';
import { log } from '../log.js';
import { scanJournals } from './session-writer.js';

/** The journal's epoch; 0 for events with no epoch line (an adoption into a new file torn before it: review r3 P2-4); undefined: no journal. */
export function journalEpoch(file: string): number | undefined {
  const f = readJournalFile(file, Number.MAX_SAFE_INTEGER, 0);
  return f.epoch || (f.lastSeq ? 0 : undefined);
}

interface SettleOptions {
  /** That session's only. */
  only?: string;
  scan?: typeof scanJournals;
  backlog(sessionId: string, epoch: number, lastSeq: number): unknown;
}

export async function settleJournalsIn(journals: string, { only, scan = scanJournals, backlog }: SettleOptions) {
  const found = await scan(journals, { only }).catch((e) => (log.warn(`boot scan: ${e?.message ?? e}`), []));
  for (const s of found) {
    if (s.skipped) continue;
    if (s.closedTurns.length) log.info(`boot scan: ${s.sessionId} closed ${s.closedTurns.length} turn(s)`);
    backlog(s.sessionId, s.epoch, s.lastSeq);
  }
  return found;
}
