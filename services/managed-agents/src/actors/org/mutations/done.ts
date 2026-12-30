// Marking a thread done, and closing what was open on it (design 026 5.4).

import type { Sql } from "../../../durable/sql.js";
import { endedForGood } from "../bot-state.js";
import { chainOf, isConversation, type SessionRec } from "../records.js";
import { liveSchedules } from "../schedule-rows.js";
import type { Changes } from "./changes.js";

/**
 * The thread-done fields, and what Done closes on the thread: its open needs are void, its open
 * `done` proposal is accepted and its other open proposals void, and its schedules are ended (design 027 5.7), and reports held for it are let go. All through `ch`, so the Undo of
 * the op restores exactly these.
 */
export function markDone(ch: Changes, s: SessionRec, outcome: string | null): void {
  const sql = ch.tx.sql;
  ch.set("session", s.id, { done_at: ch.tx.now, outcome, done_by: ch.by, earlier_at: s.keep === 1 ? null : ch.tx.now, ...(s.held === null ? {} : { held: null }) });
  for (const l of liveSchedules(sql, s.id)) ch.set("schedule", l.id, { status: "ended", status_by: ch.by, status_reason: "done" });
  for (const n of sql.exec<{ id: string }>("SELECT id FROM need WHERE session_id = ? AND state = 'open'", s.id)) ch.set("need", n.id, { state: "void" });
  for (const r of sql.exec<{ id: string; kind: string }>("SELECT id, kind FROM proposal WHERE target = ? AND state = 'open'", s.id)) {
    ch.set("proposal", r.id, { state: r.kind === "done" ? "accepted" : "void" });
  }
}

/** What an open `done` proposal the thread's own agent raised on itself says: how it finished (derive.ts `finish`). */
export const finishOf = (ch: Changes, s: SessionRec): string | null => openFinish(ch.tx.sql, s.id)?.what ?? null;

/** The open `done` proposal a thread's own agent raised on it; null when it did not say it finished. */
export const openFinish = (sql: Sql, sid: string): { what: string | null } | null =>
  sql.exec<{ what: string | null }>("SELECT what FROM proposal WHERE target = ? AND kind = 'done' AND state = 'open' AND by = ?", sid, `agent:${sid}`)[0] ?? null;

/** The fields of a thread that is open again. */
const OPEN = { done_at: null, outcome: null, done_by: null, earlier_at: null } as const;

/**
 * Reopen a thread and every Done thread above it (design 026 5.4), in `ch`. `brought_back_at` says a person did, or their actor
 * at their word, and is theirs alone: an agent does not end such a thread (thread.ts `notForAgent`). A rule that reopens one leaves it,
 * and so does an agent that takes back its own Done (`own`), which may end it again.
 * Beneath a published bot that was ended, nothing opens again (design 031 1): whoever answers a caller says so first.
 */
export function reopenChain(ch: Changes, s: SessionRec, own = false): void {
  if (endedForGood(ch.tx.sql, s)) return;
  const open = own || ch.by.startsWith("rule:") ? OPEN : { ...OPEN, brought_back_at: ch.tx.now };
  ch.set("session", s.id, open);
  for (const up of chainOf(ch.tx.sql, s).slice(1)) {
    if (up.done_at === null) continue;
    // A conversation on the way up is open because its bot is, which is next: Undo ends it with its bot again (undo.ts).
    if (isConversation(ch.tx.sql, up)) ch.conversations.add(up.id);
    ch.set("session", up.id, open);
  }
}
