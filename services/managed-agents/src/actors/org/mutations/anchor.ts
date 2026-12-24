// The audience and anchors of the row an op or proposal names.

import { readSession, threadOfTrack } from "../records.js";
import { summaryOf } from "../summary.js";
import type { Tx } from "../tx.js";

/** The thread a target names: a session, or the thread a track became (what an older client's `trk_` id means). */
export const targetThread = (tx: Tx, target: string) => (target.startsWith("trk_") ? threadOfTrack(tx.sql, target) : readSession(tx.sql, target));

/** The audience and anchors of a row an op or proposal names. */
export function anchorOf(tx: Tx, target: string): { audience: string; sessionId: string; owner: string; atSeq: number | null } | null {
  const s = targetThread(tx, target);
  if (!s) return null;
  return { audience: s.audience, sessionId: s.id, owner: s.owner, atSeq: summaryOf(s).lastSeq };
}
