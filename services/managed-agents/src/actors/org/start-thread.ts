// The one way a thread is made: its row, its surfaces, its first turn, its runner, and who is told.

import { appSurfaceNow } from "../../ids/surface-ids.js";
import type { SurfaceSpec } from "../../ids/surface-ids.js";
import type { SessionRec } from "./records.js";
import { raised } from "./schedule-result.js";
import { connectNew } from "./surfaces.js";
import type { NewSession, StartInput, Tx } from "./tx.js";

/**
 * Make the thread `n` and owe what starts it, in this transaction. Who may, and where it may go, is the caller's to
 * have checked. `surfaces`: the set it is made with; the app alone, unless a person made it from elsewhere.
 */
export function startThread(tx: Tx, n: NewSession, start: StartInput = {}, surfaces: SurfaceSpec[] = [appSurfaceNow(n.id)]): SessionRec {
  const made = tx.addSession(n);
  connectNew(tx, made.id, surfaces);
  // The first turn, owed with the session: one turn whoever retries (spec 40.1).
  tx.start(made.id, start);
  tx.sendAccess(made.id);
  // Its own group: a usage report that keeps failing must not hold the session's later owed calls (an answer's
  // turn, an interrupt), which run in order within the session's group. A person's actor is no session of theirs.
  if (made.role !== "actor") tx.owe({ group: `usage:${made.id}`, call: "usage.created", body: { sessionId: made.id, createdAt: tx.now } });
  // The thread it is under may now be told by this one (design 026 5.6).
  if (made.parent_session) tx.sendAccess(made.parent_session);
  // A thread started under a quiet run is something it raised; a run itself is not.
  if (made.parent_session && made.run_of === null) raised(tx, made.parent_session);
  return made;
}
