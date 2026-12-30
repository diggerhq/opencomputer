// `Changes`, which writes a mutation's field changes with their side effects (access, the
// interrupt of a thread marked done, a need's effect on `blocked`) and records them, so the `op`
// row's `fields` and `inverse` follow from what was written and `undo` replays them the same way.
//
// An op written here has `fields: { rows }` and `inverse: { rows }`: `"<table>:<id>" → { column:
// value }` for `session`, `need`, `proposal`, `arrangement` and `schedule` rows; in `fields` the values the op gave, in
// `inverse` the values before it. So the Undo of a Done restores exactly what that Done closed.

import { recheckSources } from "../actor.js";
import { admissionChanged, madePrivate } from "../bot-state.js";
import { becomeBot, conversationsOf, isSelf, ofSpeaker } from "../conversations.js";
import { trackLeft } from "../legacy-projection.js";
import { descendantsOf, readSession, type SessionRec } from "../records.js";
import { setRows } from "../sessions.js";
import { scheduleChanged } from "../schedule-active.js";
import { liveSchedules, type ScheduleRec } from "../schedule-rows.js";
import { summaryOf, working } from "../summary.js";
import type { Tx } from "../tx.js";
import { markDone } from "./done.js";

export type Table = "session" | "need" | "proposal" | "arrangement" | "schedule";
export const TABLES: ReadonlySet<string> = new Set(["session", "need", "proposal", "arrangement", "schedule"]);
const COLUMNS: Record<Table, Set<string>> = {
  session: new Set(["audience", "parent_session", "position", "placed_by", "done_at", "outcome", "done_by", "keep", "bot", "bot_by", "brought_back_at", "earlier_at", "title", "title_by", "writers", "was_track", "page_replies", "page_hidden_at", "held"]),
  need: new Set(["state", "answer", "answered_by", "answered_at"]),
  proposal: new Set(["state"]),
  arrangement: new Set(["visible", "set_by"]),
  schedule: new Set(["when_json", "action", "input", "overlap", "ends_at", "status", "status_by", "status_reason", "user_set"]),
};

export type Values = Record<string, unknown>;
/** `conversations`: the threads this op wrote as its bot's conversations; Undo puts back only those that still are (undo.ts). */
export type OpFields = { rows: Record<string, Values>; conversations?: string[] };
export type OpInverse = { rows: Record<string, Values> };

export class Changes {
  readonly after: Record<string, Values> = {};
  readonly before: Record<string, Values> = {};

  /** Threads whose `was_track` this cleared: `op` names anew those that still have threads under them. */
  private readonly untracked = new Set<string>();

  /** Threads written here because they are a bot's conversations, not for themselves. */
  readonly conversations = new Set<string>();

  constructor(
    readonly tx: Tx,
    readonly by: string,
  ) {}

  /** Write `values` to a row, stamp it, record it and apply the effects. False when there is no such row. */
  set(table: Table, key: string, values: Values): boolean {
    const tx = this.tx;
    const row = tx.sql.exec<Values>(`SELECT * FROM ${table} WHERE id = ?`, key)[0];
    if (!row) return false;
    const columns = Object.keys(values).filter((c) => COLUMNS[table].has(c));
    if (columns.length === 0) return true;
    const rk = `${table}:${key}`;
    const before = (this.before[rk] ??= {});
    for (const c of columns) if (!(c in before)) before[c] = row[c] ?? null;
    const after = (this.after[rk] ??= {});
    for (const c of columns) after[c] = values[c] ?? null;
    // Who reads a thread is written where what it holds moves with it (sessions.ts): only a bot's conversation is shared anew here, as its bot is.
    const plain = columns.filter((c) => !(table === "session" && c === "audience"));
    if (plain.length < columns.length) setRows(tx, row as unknown as SessionRec, { audience: String(values.audience), writers: String(values.writers ?? row.writers) });
    if (plain.length > 0) tx.sql.exec(`UPDATE ${table} SET ${plain.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, ...plain.map((c) => values[c] ?? null), key);
    tx.stamp(table, key);

    // Somebody has said where it goes: it is no longer its person's actor's to place unasked (org/actor.ts).
    if (table === "session" && "parent_session" in values) tx.sql.exec("DELETE FROM began WHERE session_id = ?", key);
    if (table === "session" && "parent_session" in values && (row.parent_session ?? null) !== (values.parent_session ?? null)) {
      // Who reaches it, and everything under it, follows from where it is.
      tx.sendAccess(key);
      // Each is stamped: to an older client, the track a thread is in is the top-level thread above it (legacy-projection.ts).
      for (const under of descendantsOf(tx.sql, key)) {
        tx.sendAccess(under.id);
        tx.stamp("session", under.id);
      }
      for (const parent of [row.parent_session, values.parent_session]) if (typeof parent === "string") tx.sendAccess(parent);
      recheckSources(tx, key);
      tx.thing(key);
    }
    if (table === "session" && "done_at" in values && values.done_at !== null && values.done_at !== undefined && (row.done_at ?? null) === null) {
      const s = readSession(tx.sql, key);
      if (s && working(summaryOf(s))) tx.interrupt(key);
    }
    // A bot's conversations end with it and are open with it (design 028 3.4), whatever ended or opened it: Done, Reopen,
    // a rule, an Undo of any of them. In this op, so its Undo restores them.
    if (table === "session" && "done_at" in values && ((row.done_at ?? null) === null) !== ((values.done_at ?? null) === null)) {
      const self = readSession(tx.sql, key)!;
      this.endedAs(self);
      // One open again that was Done since before it had conversations has its owner's at once, not at the hourly pass.
      if (self.done_at === null && isSelf(self)) becomeBot(tx, self);
      if (isSelf(self)) admissionChanged(tx, self);
    }
    // Whether its log takes a person's words, and who reaches what is beneath it, however deep, follow from whether it
    // is a bot (design 028 4.1, 5.1). Whatever makes it one, an Undo too, gives it its conversations (`becomeBot`).
    if (table === "session" && "bot" in values && (row.bot ?? 0) !== (values.bot ?? 0)) {
      if (values.bot === 1) {
        // The keyed threads that stayed beneath it are ended or open as it is, in this op, before `becomeBot` would do it outside one.
        const self = readSession(tx.sql, key)!;
        this.endedAs(self);
        // It is its owner's alone from here on (design 031 1), and what was shared with it: Undo gives each back to who read and wrote it.
        for (const { s, rows } of madePrivate(tx.sql, self)) {
          if (s.conversation_key !== null) this.conversations.add(s.id);
          this.set("session", s.id, rows);
        }
        const { audience, writers } = readSession(tx.sql, key)!;
        for (const c of conversationsOf(tx.sql, self)) {
          if (ofSpeaker(c) || (c.audience === audience && c.writers === writers)) continue;
          this.conversations.add(c.id);
          this.set("session", c.id, { audience, writers });
        }
        // What was scheduled on one while it was a thread of its own ends: a conversation's schedules are its bot's (5.1), and
        // none could be changed or ended where it stands. Rows of this op, so Undo sets them going again.
        for (const c of conversationsOf(tx.sql, self)) for (const l of liveSchedules(tx.sql, c.id)) this.set("schedule", l.id, { status: "ended", status_by: this.by, status_reason: null });
        becomeBot(tx, readSession(tx.sql, key)!);
      }
      tx.sendAccess(key);
      for (const under of descendantsOf(tx.sql, key)) {
        tx.sendAccess(under.id);
        // Its row says whether it is a conversation, which follows from this (feed-rows.ts).
        if (under.conversation_key !== null) tx.stamp("session", under.id);
      }
    }
    if (table === "session" && "writers" in values) {
      tx.sendAccess(key);
      recheckSources(tx, key);
      // A bot's writers are each of its conversations' (design 028 5.1), one made since the op an Undo replays too; a
      // published bot's conversations have their own (design 031 2, conversations.ts).
      const self = readSession(tx.sql, key)!;
      for (const c of conversationsOf(tx.sql, self)) {
        if (ofSpeaker(c) || c.writers === self.writers) continue;
        this.conversations.add(c.id);
        this.set("session", c.id, { writers: self.writers });
      }
    }
    // `was_track` is written only for older clients (mutations/track.ts): a track that is no more leaves their feed.
    if (table === "session" && "was_track" in values && typeof row.was_track === "string" && row.was_track !== values.was_track) {
      trackLeft(tx.sql, () => tx.version(), tx.now, row.was_track, String(row.audience));
      this.untracked.add(key);
    }
    if (table === "schedule") scheduleChanged(this, key, row as unknown as ScheduleRec);
    if (table === "need" && "state" in values && typeof row.session_id === "string") tx.reblock(row.session_id);
    return true;
  }

  /** A bot's conversations are ended as it is, or open as it is, as rows of this op. */
  endedAs(self: SessionRec): void {
    for (const c of conversationsOf(this.tx.sql, self)) {
      if ((self.done_at === null) !== (c.done_at === null)) this.conversations.add(c.id);
      if (self.done_at !== null && c.done_at === null) markDone(this, c, self.outcome);
      else if (self.done_at === null && c.done_at !== null) this.set("session", c.id, { done_at: null, outcome: null, done_by: null, earlier_at: null });
    }
  }

  /** The `op` row of what was written (spec 19.3). Its id. */
  op(o: { name: string; args: unknown; sessionId?: string | null; audience: string; cause?: string | null }): string {
    // Once every row is where it goes: a thread that is a track no more and still has threads under it
    // is one to an older client all the same, by an id of its own (legacy-projection.ts).
    for (const id of this.untracked) this.tx.thing(id);
    this.untracked.clear();
    return this.tx.op({
      by: this.by,
      name: o.name,
      args: o.args,
      fields: { rows: this.after, ...(this.conversations.size > 0 ? { conversations: [...this.conversations] } : {}) } satisfies OpFields,
      inverse: { rows: this.before } satisfies OpInverse,
      sessionId: o.sessionId ?? null,
      cause: o.cause ?? null,
      audience: o.audience,
    });
  }
}
