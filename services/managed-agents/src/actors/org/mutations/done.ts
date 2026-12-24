// Marking a thread done, and closing what was open on it (design 026 5.4).

import type { SessionRec } from "../records.js";
import type { Changes } from "./changes.js";

/**
 * The thread-done fields, and what Done closes on the thread: its open needs are void, its open
 * `done` proposal is accepted and its other open proposals void. All through `ch`, so the Undo of
 * the op restores exactly these.
 */
export function markDone(ch: Changes, s: SessionRec, outcome: string | null): void {
  const sql = ch.tx.sql;
  ch.set("session", s.id, { done_at: ch.tx.now, outcome, done_by: ch.by, earlier_at: s.keep === 1 ? null : ch.tx.now });
  for (const n of sql.exec<{ id: string }>("SELECT id FROM need WHERE session_id = ? AND state = 'open'", s.id)) ch.set("need", n.id, { state: "void" });
  for (const r of sql.exec<{ id: string; kind: string }>("SELECT id, kind FROM proposal WHERE target = ? AND state = 'open'", s.id)) {
    ch.set("proposal", r.id, { state: r.kind === "done" ? "accepted" : "void" });
  }
}

/** What an open `done` proposal the thread's own agent raised on itself says: how it finished (derive.ts `finish`). */
export function finishOf(ch: Changes, s: SessionRec): string | null {
  return ch.tx.sql.exec<{ what: string | null }>("SELECT what FROM proposal WHERE target = ? AND kind = 'done' AND state = 'open' AND by = ?", s.id, `agent:${s.id}`)[0]?.what ?? null;
}
