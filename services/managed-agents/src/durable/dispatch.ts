// Calls to one place outside, in order, with recovery (work 211, S6): what an actor that is the only
// writer to something (a Slack thread) sends through. It knows calls and how they ended, not what they say.
//
// Three kinds of call, by what a lost answer costs:
// - `create` makes something and answers with its id. It cannot be repeated blindly, so its row is committed
//   before it goes and its id before the next call goes. A create whose answer was lost is looked for first
//   (`find`) and retried after absence or prolonged unreadability. The commit holds the call back (16 to 23 ms, measured), and
//   so does any other write in the same event. While the actor is `ahead` a create does not wait: it goes first and
//   its row follows, and one committed mark tells a later instance that a create may have gone unrecorded.
// - `repeat` can be sent again (an edit, a deletion): nothing is stored, and a lost answer is sent again.
// - `once` can neither be repeated nor looked for (text appended to a stream): nothing is stored, and a lost
//   answer is the caller's to repair (`unknown`).
//
// One call is out at a time, whichever kind. A rate limit holds the queue until the time it names: the call
// was not taken, and what follows must not overtake it. The queue is in memory: an actor that is evicted
// loses the calls nobody stored, and its caller derives them again. `aside` is for what has no place in the
// order (a status): it goes beside the queue, so that it holds nothing back. `apart` is for long work whose result
// a later call needs (a file's bytes): beside the queue too, and beside each other.

import { RetryAfter } from "./outbox.js";
import type { Sql } from "./sql.js";

export interface Call {
  method: string;
  args: Record<string, unknown>;
}

/** How one try ended. `unknown`: it was sent and no answer says whether it took. */
export type Reply = { did: "done"; id?: string } | { did: "refused"; code: string } | { did: "limited"; ms: number; storing?: true } | { did: "unknown"; code: string };

export type Outcome =
  /** `earlier`: a create that was already there, made with other arguments or since written to, so what it holds may differ. */
  | { type: "done"; id?: string; earlier?: true }
  | { type: "failed"; code: string }
  /** `once` only. */
  | { type: "unknown" }
  /** The generation no longer holds the place: nothing was sent, or what was sent is no longer this caller's to act on. */
  | { type: "stale" };

export interface Outside {
  /** Send the call. It never throws, and ends by itself (a timeout is `unknown`). */
  call(call: Call, current: () => boolean): Promise<Reply>;
  /** The id of what the create under `key`, sent at `since`, made; undefined when it is not there. Throws when it cannot tell. */
  find(key: string, call: Call, since: number): Promise<string | undefined>;
  /** Whether this generation holds the place now. Without one, for an owed post: whether there still is a place to post to. */
  holds(generation?: number): boolean;
  /** An instance found that the one before it was ahead, and looked for the create it may have sent. For counting doubles. */
  recovered?(what: "found" | "absent" | "unreadable"): void;
  /** A recorded create was retried without a readable history. Either try may have landed. */
  blind?(method: string): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

/** A create may still be landing just after its answer was lost: not finding it counts only this long after. */
export const LANDING_MS = 5_000;
/** Past this a create that cannot be looked for is sent again: twice is better than never. */
export const UNREADABLE_MS = 2 * 60_000;
/** Waits before a lost answer is asked about again, the last one repeated. */
const AGAIN_MS = [1_000, 2_000, 5_000, 15_000, 30_000];
/** Tries of a `repeat` whose answers are all lost. */
const REPEATS = 5;
/** How many times a create is sent before it counts as failed. */
const CREATES = 3;
/** A rate limit that names no time. */
const LIMITED_MS = 1_000;

/** The key of the mark `ahead` keeps, beside the callers' keys. */
const AHEAD = "";

/** A migration step: what was created, by the caller's key. `at`: when it was last sent. */
export const dispatchTable = (sql: Sql): void =>
  void sql.exec("CREATE TABLE _created (key TEXT PRIMARY KEY, call TEXT NOT NULL, at INTEGER NOT NULL, sends INTEGER NOT NULL, id TEXT)");

interface Created {
  call: string;
  at: number;
  sends: number;
  id: string | null;
}

/** An attempt that may be made again after a lost answer, a bounded number of times. */
function repeatable(attempt: () => Promise<Reply>): () => Promise<Reply> {
  let lost = 0;
  return async () => {
    const reply = await attempt();
    return reply.did === "unknown" && ++lost >= REPEATS ? { did: "refused", code: reply.code } : reply;
  };
}

/** Make one per actor and keep it: the order is held in it. */
export class Dispatch {
  private tail: Promise<unknown> = Promise.resolve();
  private asides: Promise<unknown> = Promise.resolve();
  /** An instance before this one was ahead when it went: a create without a row may be there already. */
  private unsure: boolean;
  private readonly woke: number;
  /** Per method, when its rate limit ends. */
  private readonly limits = new Map<string, number>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly sql: Sql,
    private readonly outside: Outside,
  ) {
    this.now = outside.now ?? Date.now;
    this.sleep = outside.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.woke = this.now();
    this.unsure = this.row(AHEAD) !== undefined;
  }

  /**
   * From here `create` waits for no write, until `level`. Call it when output is expected and before there is any:
   * in the event that sends, this write would hold the call back itself.
   */
  ahead(): void {
    this.sql.exec("INSERT INTO _created (key, call, at, sends) VALUES (?, '', ?, 0) ON CONFLICT(key) DO NOTHING", AHEAD, this.now());
  }

  /** Everything asked for has ended and no more is expected. An instance evicted before this costs the next one a `find`. */
  level(): void {
    this.sql.exec("DELETE FROM _created WHERE key = ?", AHEAD);
    this.unsure = false;
  }

  /** `key` names what is made, the same in every generation: a second create under it makes nothing. */
  create(key: string, call: Call, generation: number): Promise<Outcome> {
    return this.held(generation, () => this.tryCreate(key, call, generation));
  }

  repeat(call: Call, generation: number): Promise<Outcome> {
    return this.held(generation, repeatable(() => this.send(call, generation)));
  }

  once(call: Call, generation: number): Promise<Outcome> {
    return this.held(generation, () => this.send(call, generation), true);
  }

  /** A repeatable call beside the queue, after the asides before it; tried only while it is still `wanted`. */
  aside(call: Call, generation: number, wanted: () => boolean): Promise<Outcome> {
    const result = this.asides.then(() => this.tries(generation, repeatable(async () => (wanted() ? this.send(call, generation) : { did: "done" }))));
    this.asides = result.catch(() => undefined);
    return result;
  }

  /** `work` can be done again from its start: what a try that was lost left behind shows nowhere. */
  apart(work: () => Promise<Reply>, generation: number): Promise<Outcome> {
    return this.tries(generation, repeatable(work));
  }

  /**
   * A keyed post keeps its place through retries while this instance lives. The outbox resumes it
   * after eviction. No generation holds it: only the end of the place stops it. An unkeyed call
   * must be repeatable (a reaction) and does not hold the queue.
   * A refusal is final: its code is the answer, and the row is through.
   */
  async owed(call: Call, key?: string): Promise<string | undefined> {
    if (key !== undefined) {
      const outcome = await this.queued(() => this.tries(undefined, () => this.tryCreate(key, call)));
      return outcome.type === "failed" ? outcome.code : undefined;
    }
    const reply = await this.send(call);
    if (reply.did === "done") return undefined;
    if (reply.did === "refused") return reply.code;
    if (reply.did === "limited") throw new RetryAfter(`${call.method}: rate limited`, reply.ms);
    throw new Error(`${call.method}: ${reply.code}`);
  }

  /** The id of what was created under `key`, if it is known. */
  created(key: string): string | undefined {
    return this.row(key)?.id ?? undefined;
  }

  /** Whether `id` is something created here. */
  made(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM _created WHERE id = ?", id).length > 0;
  }

  /**
   * What was created since `ahead` and has an id and still needs accounting for, oldest first; nothing once it is `level`. It is the only record of
   * a message that whoever drives this dispatch made and did not come to keep (the thread writer's `strays`), so
   * `forget` must not take what is younger than the mark.
   */
  unlevel(): { key: string; call: Call; id: string }[] {
    const mark = this.row(AHEAD);
    if (!mark) return [];
    return this.sql
      .exec<{ key: string; call: string; id: string }>("SELECT key, call, id FROM _created WHERE id IS NOT NULL AND key != ? AND at >= ? AND call != '{}' ORDER BY at, rowid", AHEAD, mark.at)
      .map((row) => ({ key: row.key, call: JSON.parse(row.call) as Call, id: row.id }));
  }

  /** A stray was closed. Keep its identity for replay but release the call that recovery needed. */
  accounted(key: string, id: string): void {
    this.sql.exec("UPDATE _created SET call = '{}' WHERE key = ? AND id = ?", key, id);
  }

  /** Forget what was created before `before`: a create under its key would make it again. */
  forget(before: number): void {
    this.sql.exec("DELETE FROM _created WHERE id IS NOT NULL AND at < ?", before);
  }

  private held(generation: number, attempt: () => Promise<Reply & { earlier?: true }>, once = false): Promise<Outcome> {
    return this.queued(() => this.tries(generation, attempt, once));
  }

  /** Try until it is over, under the generation before each try and after it. */
  private async tries(generation: number | undefined, attempt: () => Promise<Reply & { earlier?: true }>, once = false): Promise<Outcome> {
    for (let lost = 0, limited = 0; ; ) {
      if (!this.outside.holds(generation)) return { type: "stale" };
      const reply = await attempt();
      if (!this.outside.holds(generation)) return { type: "stale" };
      if (reply.did === "done") return { type: "done", ...(reply.id === undefined ? {} : { id: reply.id }), ...(reply.earlier ? { earlier: true } : {}) };
      if (reply.did === "refused") return { type: "failed", code: reply.code };
      if (reply.did === "unknown" && once) return { type: "unknown" };
      // A persistent limit must not strand every later method. A file can separately wait ten minutes for storage.
      if (reply.did === "limited" && !reply.storing && ++limited >= 8) return { type: "failed", code: "ratelimited" };
      await this.sleep(reply.did === "limited" ? reply.ms || LIMITED_MS : AGAIN_MS[Math.min(lost++, AGAIN_MS.length - 1)]!);
    }
  }

  private queued<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async send(call: Call, generation?: number): Promise<Reply> {
    const left = (this.limits.get(call.method) ?? 0) - this.now();
    if (left > 0) return { did: "limited", ms: left };
    const reply = await this.outside.call(call, () => this.outside.holds(generation));
    if (reply.did !== "limited") return reply;
    const ms = reply.ms > 0 ? reply.ms : LIMITED_MS;
    this.limits.set(call.method, this.now() + ms);
    return { did: "limited", ms };
  }

  /** One try of a create: what an earlier one left behind is settled before anything is sent. */
  private async tryCreate(key: string, call: Call, generation?: number): Promise<Reply & { earlier?: true }> {
    const args = JSON.stringify(call);
    const row = this.row(key);
    // Its id was known, so whoever learned it may have written to it since.
    if (row?.id) return { did: "done", id: row.id, earlier: true };
    const earlier = row && row.call !== args ? { earlier: true as const } : {};
    const mark = row || generation === undefined ? undefined : this.row(AHEAD);
    if (mark) {
      if (this.unsure) {
        // It was sent only if that instance went within a commit of sending it, so not finding it is believed at once.
        let readable = true;
        let id: string | undefined;
        try {
          id = await this.outside.find(key, call, mark.at);
        } catch (error) {
          if (error instanceof RetryAfter) return { did: "limited", ms: error.retryAfterMs };
          if (this.now() - this.woke < UNREADABLE_MS) return { did: "unknown", code: "unreadable" };
          readable = false;
        }
        if (!this.outside.holds(generation)) return { did: "refused", code: "stale" };
        // On replay a file and the following message can become ready in the opposite order.
        // Multiple evictions can lose multiple rows. Keep checking until level().
        this.outside.recovered?.(id !== undefined ? "found" : readable ? "absent" : "unreadable");
        if (id !== undefined) {
          this.sent(key, args);
          this.landed(key, { did: "done", id });
          return { did: "done", id, earlier: true };
        }
      }
      // The request leaves inside `send`, before its first await; a write made after that does not hold it.
      const sending = this.send(call, generation);
      this.sent(key, args);
      return this.landed(key, await sending);
    }
    let blind = false;
    if (row) {
      const waited = this.now() - row.at;
      try {
        const id = await this.outside.find(key, JSON.parse(row.call) as Call, row.at);
        if (id !== undefined) {
          this.sql.exec("UPDATE _created SET id = ? WHERE key = ?", id, key);
          return { did: "done", id, ...earlier };
        }
        if (waited < LANDING_MS) return { did: "unknown", code: "not_found_yet" };
      } catch (error) {
        if (error instanceof RetryAfter) return { did: "limited", ms: error.retryAfterMs };
        if (waited < UNREADABLE_MS) return { did: "unknown", code: "unreadable" };
        blind = true;
      }
      if (!this.outside.holds(generation)) return { did: "refused", code: "stale" };
      if (row.sends >= CREATES) {
        this.sql.exec("DELETE FROM _created WHERE key = ?", key);
        return { did: "refused", code: "unknown_outcome" };
      }
    }
    // Committed before the call leaves: a Durable Object holds a request until the writes before it are durable.
    this.sent(key, args);
    const sent = await this.send(call, generation);
    if (row && sent.did === "limited") {
      // The limit settles only this attempt. The previous one may still be in Slack.
      this.sql.exec("UPDATE _created SET call = ?, at = ?, sends = ? WHERE key = ?", row.call, row.at, row.sends, key);
      return sent;
    }
    const reply = this.landed(key, sent);
    // A refusal or a rate limit cannot have made a second message.
    if (blind && (reply.did === "done" || reply.did === "unknown")) this.outside.blind?.(call.method);
    return reply;
  }

  private sent(key: string, args: string): void {
    this.sql.exec(
      "INSERT INTO _created (key, call, at, sends) VALUES (?, ?, ?, 1) ON CONFLICT(key) DO UPDATE SET call = excluded.call, at = excluded.at, sends = sends + 1",
      key,
      args,
      this.now(),
    );
  }

  /** Keep how a create ended. */
  private landed(key: string, reply: Reply): Reply {
    if (reply.did === "done" && reply.id !== undefined) this.sql.exec("UPDATE _created SET id = ? WHERE key = ?", reply.id, key);
    else if (reply.did === "done" || reply.did === "unknown") {
      // Keep the send time: a timeout can exceed the clock skew allowed by the history lookup.
      return { did: "unknown", code: reply.did === "unknown" ? reply.code : "no_id" };
    } else this.sql.exec("DELETE FROM _created WHERE key = ?", key);
    return reply;
  }

  private row(key: string): Created | undefined {
    return this.sql.exec<Created>("SELECT call, at, sends, id FROM _created WHERE key = ?", key)[0];
  }
}
