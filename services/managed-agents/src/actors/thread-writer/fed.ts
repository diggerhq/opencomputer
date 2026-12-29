// The feed of the session a thread shows, between the object's row and its `Feed` (feed.ts): which session is fed,
// where its fold is kept, where its log is read, and where its calls go.
//
// Shadow is not a mode of the fold or of the sender. The same fold makes the same calls through the same `sender`;
// what differs is the dispatch under it. Under a generation that holds the thread it is the thread's `Dispatch`. Under
// any other it is `shadow`, which sends nothing, answers as Slack would have, and says each call it was asked for
// (`shadow.call`): the method, when, the generation, and what text the call covers. No text leaves the object.

import type { Block } from "../../../../../computer/contracts/slack/message-writer.js";
import { seen, type Call as FoldCall, type Lost } from "../../../../../computer/contracts/slack/thread-fold.js";
import { alarms } from "../../durable/alarms.js";
import type { Call, Dispatch, Outcome } from "../../durable/dispatch.js";
import type { Sql } from "../../durable/sql.js";
import type { Emitter } from "../../telemetry/log-emitter.js";
import { NOT_BEGUN_MS, REREAD_MOST_MS, REREAD_MS, REREAD_SLOWEST_MS, type ThreadFed, type ThreadHolder, type ThreadState } from "./contract.js";
import { KEPT, noTurns, placeOf, trimAsked, trimmable, turnOf, type Where, type Whose } from "./asked.js";
import { begun, Feed, type At, type FedDelta, type FedEvent, type FeedOptions, type Kept, type Shortened } from "./feed.js";
import { messageCall } from "../../../../../computer/contracts/slack/slack-call.js";
import { fresh, sender, type Sends } from "./show.js";
import type { SlackPlace } from "./slack-thread.js";
import { about, advance, holds, mark, marked, read, retired } from "./store.js";

/** How long a call waits for the `open` of its turn, which may arrive after the turn's first events. */
export const PLACE_MS = 30_000;
/** Per writer, across every missing root. No copy of an event is queued here. */
const MAX_WAITING = 128;
const MAX_BYTES = 256 * 1024;
/** What a call fails with whose turn no `open` told the place of. It is not sent anywhere else. */
export const NO_PLACE = "no_place";

export interface FedOptions {
  sql: Sql;
  emit: Emitter;
  /** The session's log after a place in it (SessionLog's events read). */
  log(session: string, after: At): ReturnType<FeedOptions["log"]>;
  /** The thread in Slack, for the generation that holds it. `level`: everything asked of it has ended (the dispatch's). */
  place(state: ThreadState): { dispatch: Sends & Pick<Dispatch, "level" | "unlevel" | "accounted">; slack: Pick<SlackPlace, "upload"> };
  /** The bytes of one of the session's attachments, or null while they are not stored. */
  stored(state: ThreadState, attachment: string): Promise<ReadableStream | null>;
  /** Tell the session's log that a call failed for good (design 029: `delivery.failed`). */
  lost(state: ThreadState, key: string, lost: Lost): Promise<Outcome>;
  card?: (spec: unknown) => { text: string; blocks: Block[] };
  now?: () => number;
}

/** The characters of model text a Slack call carries. */
function chars(call: Call): number {
  const chunks = (call.args as { chunks?: { type?: string; text?: string }[] }).chunks;
  if (Array.isArray(chunks)) return chunks.reduce((n, c) => n + (c.type === "markdown_text" ? (c.text?.length ?? 0) : 0), 0);
  const text = (call.args as { markdown_text?: unknown }).markdown_text;
  return typeof text === "string" ? text.length : 0;
}

export class Fed {
  private now: { session: string; generation: number; holder: ThreadHolder; feed: Feed } | undefined;
  private made = 0;
  /** Set by `leave`: until the closes it asked for are answered. No feed is given out after it. */
  private leaving: Promise<void> | undefined;
  /** The streams this object asked to be stopped, by Slack id. */
  private readonly stopped = new Set<string>();
  /** The turn of the call that is being handed to the dispatch, when the call names one. */
  private calling: string | undefined;
  /** Calls of a bot's turn whose place no `open` has told yet, in order (`placed`). */
  private unplaced: { whose: Whose; until: number; bytes: number; go(at: Where | undefined): void }[] = [];
  private eventsWaiting = 0;
  private bytesWaiting = 0;
  private waiting: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly o: FedOptions) {}

  /**
   * The session is being deleted (the object's `erase`, before it forgets): every message the feed has open is closed
   * as it stands, and nothing said of the session is folded from here on. An object that woke has what it kept, and
   * closes what is open in that; the log is not read for it: a stream begins from live text, which the log does not
   * hold, and a deleted session's log answers nothing. What the kept fold does not know is stopped after (`strays`).
   * Resolves when the closes are answered, which is when the object may forget: a stop needs the row and the
   * dispatch, and both go with the rest.
   */
  leave(): Promise<void> {
    if (this.leaving) return this.leaving;
    const row = read(this.o.sql);
    if (!row) return (this.leaving = Promise.resolve());
    const known = this.known(row);
    // Nothing kept and no feed here: no message is open that a fold knows.
    const feed = this.now?.session === row.session || row.fold !== null ? this.feed(row.session, false) : undefined;
    // Calls that wait for a place were never sent, and nobody opens a turn of a deleted session.
    this.placed(true);
    this.leaving = (feed ? feed.retire() : Promise.resolve()).then(() => this.strays(row, known));
    return this.leaving;
  }

  /** The Slack ids of the messages the kept fold has, and the folds given up with it. */
  private known(row: ThreadState): Set<string> {
    const kept = row.fold as Kept | null;
    return new Set((kept ? [kept.saved, ...(kept.owed ?? [])] : []).flatMap((saved) => seen(saved.fold).map((m) => m.ts)));
  }

  /**
   * Stop each stream the thread has that no fold here accounts for, as it stands: one chunk-less `chat.stopStream`
   * through the dispatch. A fold is kept at most once per event and not while a block has live text, so an object
   * that woke may have a stream in Slack its fold does not know; the dispatch's record of what it created is the
   * only place that has it (design 029, S4). Accounted for: a message in `known` (what was kept), and one this
   * object stopped. A replay can start another message before the stop of an older stray lands, so a
   * later known message proves nothing about earlier ones. Only check since the dispatch's `ahead`: a thread at
   * rest has none. A message the fold was through with before it was kept, in a turn that still runs, may be
   * stopped a second time, which Slack refuses and nobody sees. Shadow has no such record and stops nothing.
   *
   * Asked for on the delete, and by an object that woke once it has read the log to its end (the feed's `reached`):
   * a stream's start leaves on the event, before the log holds it, so the object before this one may have begun one
   * for a turn the log never came to hold. `making`: the names of the messages a fold is making now, whose answer
   * may not be in; they are accounted for too. `left`: called once, in the same pass and before any stop is
   * answered, when there is a stray, with the threads the strays are in: the turn that began one also said a status
   * there, and no close takes a status back.
   */
  private async strays(row: ThreadState, known: Set<string>, making: string[] = [], left?: (threads: Set<string>) => void): Promise<void> {
    const now = read(this.o.sql);
    if (!now || now.holder !== "platform" || now.session !== row.session || now.generation !== row.generation) return;
    const { dispatch } = this.o.place(now);
    const made = dispatch.unlevel();
    const names = new Set(making.map((name) => `${now.session}/${name}`));
    const mine = (m: { key: string; id: string }) => known.has(m.id) || this.stopped.has(m.id) || names.has(m.key);
    const strays = made.filter((m) => m.call.method === "chat.startStream" && !mine(m));
    if (strays.length) left?.(new Set(strays.flatMap((m) => (typeof m.call.args.thread_ts === "string" ? [m.call.args.thread_ts] : []))));
    await Promise.all(
      strays.map(async (m) => {
        const outcome = await dispatch.repeat(messageCall({ channel: now.thread.channel, recipientUserId: "" }, { op: "stop", ts: m.id, chunks: [] }), now.generation);
        if (outcome.type === "done") dispatch.accounted(m.key, m.id);
      }),
    );
  }

  /** The session is deleted (the object's `erase`): the Feed sends and stores nothing more, and what it held goes. */
  end(): void {
    this.placed(true);
    this.now?.feed.end();
    this.now = undefined;
  }

  /** Record the deadline even across eviction. An answered turn needs no extra row. */
  accepts(turn: string, dispatched: number): boolean {
    const row = this.o.sql.exec<{ since: number; ended: number | null }>("SELECT since, ended FROM missing WHERE turn = ?", turn)[0];
    if (!row) {
      // Even an RPC already in flight cannot restore an unknown root behind the last KEPT known dispatches.
      // Do not forget a known root still referenced by a delayed file or ask.
      return !this.o.sql.exec("SELECT 1 FROM asked WHERE dispatched > ? AND NOT EXISTS (SELECT 1 FROM asked WHERE turn = ?) LIMIT 1 OFFSET ?", dispatched, turn, KEPT - 1).length;
    }
    if (row.ended !== null) return false;
    if ((this.o.now ?? Date.now)() >= row.since + PLACE_MS) {
      this.fail(turn);
      return false;
    }
    this.o.sql.exec("DELETE FROM missing WHERE turn = ?", turn);
    return true;
  }

  private fail(turn: string): void {
    const now = (this.o.now ?? Date.now)();
    const [row] = this.o.sql.exec<{ since: number }>("UPDATE missing SET ended = ? WHERE turn = ? AND ended IS NULL RETURNING since", now, turn);
    if (!row) return;
    this.o.sql.exec("DELETE FROM missing WHERE rowid IN (SELECT rowid FROM missing WHERE ended IS NOT NULL ORDER BY ended DESC, rowid DESC LIMIT -1 OFFSET ?)", KEPT);
    this.o.emit("thread.no_place", { gateway_session_id: read(this.o.sql)?.session, public_turn_id: turn, waited_ms: now - row.since }, "warn");
  }

  /** A cold writer also ends the wait without traffic. */
  expire(): void {
    const now = (this.o.now ?? Date.now)();
    for (const { turn } of this.o.sql.exec<{ turn: string }>("SELECT turn FROM missing WHERE ended IS NULL AND since <= ?", now - PLACE_MS)) this.fail(turn);
    this.placed();
    const next = this.o.sql.exec<{ since: number }>("SELECT since FROM missing WHERE ended IS NULL ORDER BY since LIMIT 1")[0];
    if (next) alarms.set(this.o.sql, "place", next.since + PLACE_MS);
  }

  /** A fold keeps processing events while a call waits. Bound that work as well as the waiting calls. */
  private account(event: FedEvent | FedDelta): void {
    if (!this.unplaced.length) return;
    this.bytesWaiting += new TextEncoder().encode(JSON.stringify(event)).length;
    if (++this.eventsWaiting > MAX_WAITING || this.bytesWaiting > MAX_BYTES) this.placed(false, undefined, true);
  }

  /** The fold closes in order. When the next known turn starts, a missing predecessor cannot hold its close. */
  placed(over = false, started?: string, full = false): void {
    const now = (this.o.now ?? Date.now)();
    const waiting = this.unplaced;
    if (!waiting.length) return;
    this.unplaced = [];
    const row = read(this.o.sql);
    for (const one of waiting) {
      const at = row ? placeOf(this.o.sql, row.thread, one.whose) : undefined;
      if (at || over || !row) one.go(at);
      else if (full || now >= one.until || (started !== undefined && started !== one.whose.turn)) {
        this.fail(one.whose.turn!);
        one.go(undefined);
      } else this.unplaced.push(one);
    }
    clearTimeout(this.waiting);
    this.waiting = undefined;
    this.wait();
  }

  private place(whose: Whose, call?: FoldCall): Promise<Where | undefined> {
    const now = (this.o.now ?? Date.now)();
    const { turn } = whose;
    if (turn === undefined || this.leaving) return Promise.resolve(undefined);
    if (this.o.sql.exec("INSERT OR IGNORE INTO missing (turn, since) VALUES (?, ?) RETURNING turn", turn, now).length) alarms.set(this.o.sql, "place", now + PLACE_MS);
    const [row] = this.o.sql.exec<{ since: number; ended: number | null }>("SELECT since, ended FROM missing WHERE turn = ?", turn);
    if (!row || row.ended !== null) return Promise.resolve(undefined);
    const until = row.since + PLACE_MS;
    const bytes = new TextEncoder().encode(JSON.stringify({ whose, call })).length;
    // The in-memory calls disappear on eviction, so bound the durable waits independently too.
    const full = this.o.sql.exec("SELECT 1 FROM missing WHERE ended IS NULL LIMIT 1 OFFSET ?", MAX_WAITING).length;
    if (full || now >= until || this.unplaced.length >= MAX_WAITING || this.unplaced.reduce((n, w) => n + w.bytes, bytes) > MAX_BYTES) {
      this.fail(turn);
      this.placed(false, undefined, true);
      return Promise.resolve(undefined);
    }
    return new Promise((go) => {
      if (!this.unplaced.length) this.eventsWaiting = this.bytesWaiting = 0;
      this.unplaced.push({ whose, until, bytes, go });
      this.wait();
    });
  }

  private wait(): void {
    if (this.waiting || !this.unplaced.length) return;
    const first = Math.min(...this.unplaced.map((one) => one.until));
    this.waiting = setTimeout(() => this.placed(), Math.max(0, first - (this.o.now ?? Date.now)()));
  }

  /**
   * The thread was bound to `session` (the object's `open`). `began`: by this call, so nothing can have been missed;
   * otherwise the Feed, if this object has none, is one that woke. False when the turn it announces is one the fold
   * has passed and left (an owed `open` that came late): nothing of it is still to be shown. `head`: what the log
   * held when the turn was dispatched, not the place an earlier one is still to be read from.
   */
  opened(session: string, began: boolean, head = 0, turnId?: string): boolean {
    const feed = this.feed(session, !began);
    if (!feed) return true;
    const { seq: stands, busy } = feed.stands;
    // The announced turn is past both: where the fold stands, and what the log held when `open` was said. A fold
    // that is behind then passes its own place by reading the turn before, and would stop there.
    mark(this.o.sql, (this.o.now ?? Date.now)(), Math.max(stands, head), turnId);
    return busy || stands <= head;
  }

  /**
   * The alarm that `open` armed: the log is read from where the fold stands. It answers how long from now it is to be
   * read again, 0 for not at all. Again while a turn runs, or while the turn `open` announced is not in the log yet
   * and `open` was not long ago. A turn that ended is not waited on: the next one's `open` arms the alarm again. Nor
   * is one whose `open` is a day old: a turn the log never ends would be read for ever. The wait is as long as the
   * log has been silent (since its last `committed`, or the `open`), no less than `REREAD_MS` and no more than
   * `REREAD_SLOWEST_MS`: each read that finds silence is followed by one twice as far off, and the first word
   * heard brings it back. Nothing is kept for it.
   */
  async reread(): Promise<number> {
    const row = read(this.o.sql);
    const awake = this.now?.feed;
    const feed = row && this.feed(row.session);
    if (!feed) return 0;
    const before = feed.stands.seq;
    const { seq, busy } = await feed.reread(REREAD_MS);
    // Deleted while the log was read, or being deleted: nothing is said or armed for it.
    if (retired(this.o.sql) || this.leaving) return 0;
    // What the thread was not told and the log held: how often the feed's calls are lost. An upper bound: events said
    // while the read was out count too. `woke`: the alarm woke this object, which reads from the stored cursor whether
    // or not a call was lost, so its count says nothing about loss.
    if (seq > before) this.o.emit("thread.caught_up", { events: seq - before, woke: feed !== awake });
    const opened = marked(this.o.sql);
    if (!opened) return 0;
    const now = (this.o.now ?? Date.now)();
    const age = now - opened.at;
    // Entries drained together share the same head. Finishing one does not prove that
    // the later turn was seen. A refused or steered turn still has the normal time limit.
    const waiting = opened.turnId ? feed.turn !== opened.turnId : seq <= opened.seq;
    if (!(busy ? age < REREAD_MOST_MS : waiting && age < NOT_BEGUN_MS)) return 0;
    return Math.min(REREAD_SLOWEST_MS, Math.max(REREAD_MS, now - Math.max(feed.heardAt, opened.at)));
  }

  events(input: ThreadFed & { events: FedEvent[] }): void {
    this.feed(input.session)?.events(input.epoch, input.events);
  }

  deltas(input: ThreadFed & { deltas: FedDelta[] }): void {
    this.feed(input.session)?.deltas(input.epoch, input.deltas);
  }

  committed(input: ThreadFed & { seq: number }): void {
    this.feed(input.session)?.committed(input.epoch, input.seq);
  }

  /**
   * The Feed of `session`, if the thread shows it: made from the row when this object has none, or when the thread
   * changed hands since the one it has was made. A fold does not cross that: what it names in Slack is its holder's
   * (shadow's ids name nothing there), so the new holder begins a fresh fold where the kept one stood, and replays
   * nothing (design 029, S7). Whoever moves the holder clears the row's fold in the same statement, so that an object
   * that wakes after it does not take the old holder's fold for its own.
   */
  private feed(session: string, woke = true): Feed | undefined {
    const row = read(this.o.sql);
    if (!row || row.session !== session || this.leaving) return undefined;
    const mine = this.now?.session === session;
    if (mine && this.now!.generation === row.generation && this.now!.holder === row.holder) return this.now!.feed;
    // The thread shows another session by now, or another holder writes it: the one before sends nothing more.
    this.now?.feed.end();
    const kept = (mine ? null : (row.fold as Kept | null)) ?? begun(this.fresh(), { epoch: row.epoch, seq: row.cursor });
    // The thread in Slack, when the platform holds it as this Feed is made; shadow otherwise.
    const place = row.holder === "platform" ? this.o.place(row) : undefined;
    let made: Feed | undefined;
    const send = this.sender(row, place, () => made);
    made = new Feed(kept, {
      ...(row.thread.bot !== undefined && row.thread.ts === null ? { account: (event: FedEvent | FedDelta) => this.account(event) } : {}),
      send,
      // A read that fails is tried again by the feed, slower each time; said each time, or a writer that can never read its log looks well.
      log: async (after) => {
        try {
          return await this.o.log(session, after);
        } catch (error) {
          this.o.emit("thread.log_unread", { epoch: after.epoch, seq: after.seq, message: String(error).slice(0, 200) }, "warn");
          throw error;
        }
      },
      keep: (k, level) => {
        // After `erase` there is no row, so this would write nothing; neither is the dispatch asked anything.
        if (retired(this.o.sql)) return;
        advance(this.o.sql, row, { epoch: k.epoch, cursor: k.cursor }, k);
        if (row.thread.bot !== undefined) trimAsked(this.o.sql, ...trimmable([k.saved, ...(k.owed ?? [])]));
        // The mark `open` left (the dispatch's `ahead`) goes with the turn's last store: an object that wakes after
        // it reads nothing from Slack before its first message.
        if (level && place && holds(this.o.sql, row.generation)) place.dispatch.level();
      },
      fresh: (at) => this.fresh(at),
      refused: (card_id, reason) => this.o.emit("thread.card_refused", { gateway_session_id: session, card_id, reason }, "warn"),
      ...(this.o.card ? { card: this.o.card } : {}),
      woke: woke && !mine,
      restarted: (why, shortened) => this.restarted(why, shortened),
      // An object that woke cannot know what the one before it showed: said as "may", an upper bound (design 029).
      turned: (why, open) => {
        for (const _ of open) this.o.emit("thread.shortened", { why, known: false });
      },
      // Shadow keeps no record of what it "made": its ids name nothing in Slack.
      // A fold that is in a turn at the log's end ends its own status; one at rest says nothing more by itself.
      ...(place
        ? {
            reached: (known) =>
              void this.strays(row, new Set(known.ts), known.keys, (threads) => {
                if (known.busy) return;
                for (const threadTs of row.thread.bot === undefined ? [undefined] : threads) void send({ n: 0, to: "session", status: "active" }, undefined, threadTs === undefined ? undefined : { threadTs });
              }),
          }
        : {}),
      ...(this.o.now ? { now: this.o.now } : {}),
    });
    this.now = { session, generation: row.generation, holder: row.holder, feed: made };
    return made;
  }

  private fresh(at?: At) {
    const a = about(this.o.sql);
    if (!a) throw new Error("the thread shows no session");
    const saved = fresh({ session: a.facts, ...(at ? { from: at } : {}) });
    return read(this.o.sql)?.thread.bot === undefined ? saved : { ...saved, turns: noTurns() };
  }

  private restarted(why: string, shortened: Shortened[]): void {
    this.o.emit("thread.restarted", { why, shortened: shortened.length });
    // Text a person saw is taken back: the one case (design 029, "Unconfirmed text"). Said, so that how often is known.
    for (const s of shortened) this.o.emit("thread.shortened", { why, known: true, from_chars: s.from, to_chars: s.to });
  }

  /**
   * Where a Feed's calls go: the thread's dispatch when the platform held the thread as the Feed was made, `shadow`
   * when it did not. A call made after the thread changed hands is not sent.
   */
  private sender(state: ThreadState, place: ReturnType<FedOptions["place"]> | undefined, feed: () => Feed | undefined): (call: FoldCall, whose?: Whose, at?: Where) => Promise<Outcome> {
    const held = place !== undefined;
    const send = sender({
      dispatch: place?.dispatch ?? this.shadow(state, feed),
      // Shadow's `apart` does not run the work, so nothing is uploaded.
      slack: place?.slack ?? { upload: () => async () => ({ did: "done" }) },
      thread: state.thread,
      session: () => {
        const a = about(this.o.sql);
        return { id: state.session, title: a?.title ?? "", starter: a?.starter ?? "" };
      },
      generation: state.generation,
      stored: (attachment) => this.o.stored(state, attachment),
      // What shadow did not send did not fail: the log is told nothing.
      lost: (key, lost) => (held ? this.o.lost(state, key, lost) : Promise.resolve({ type: "done" })),
    });
    const sent = (call: FoldCall, whose: Whose = {}, told?: Where): Promise<Outcome> => {
      // A writer whose session is deleted has no row (store.ts `erase`): every call a Feed still makes ends here.
      const now = read(this.o.sql);
      if (!now || now.session !== state.session || now.generation !== state.generation || now.holder !== state.holder) return Promise.resolve({ type: "stale" });
      let at = told;
      if (!at && state.thread.bot !== undefined && call.to !== "log" && call.to !== "channel") {
        at = placeOf(this.o.sql, state.thread, whose);
        if (!at) {
          return this.place(whose, call).then((place) => {
            if (place) return sent(call, whose, place);
            return { type: "failed", code: NO_PLACE };
          });
        }
      }
      if (at && call.to === "session" && call.status === "processing" && whose.turn && this.unplaced.length) this.placed(false, whose.turn);
      this.calling = turnOf(call);
      if (call.to === "message" && call.intent.op === "stop") this.stopped.add(call.intent.ts);
      try {
        return send(call, at);
      } finally {
        this.calling = undefined;
      }
    };
    return sent;
  }

  /** A dispatch that sends nothing and says what it was asked for. Ids are its own: nothing of Slack's is named by them. */
  private shadow(state: ThreadState, feed: () => Feed | undefined): Sends {
    const say = (call: Call): void => {
      const n = chars(call);
      const { first, last } = (n > 0 ? feed()?.textSpan(n) : undefined) ?? {};
      // The call's own turn: a stop of one turn's message made after the next began counts against the first.
      const turn = this.calling ?? feed()?.turn;
      this.o.emit("shadow.call", {
        session_key: state.session,
        gateway_session_id: state.session,
        ...(turn ? { public_turn_id: turn } : {}),
        method: call.method,
        requested_at: (this.o.now ?? Date.now)(),
        generation: state.generation,
        ...(n > 0 ? { text_chars: n } : {}),
        ...(first && last ? { offset_unit: "shown", first_item: first.item, first_offset: first.offset, last_item: last.item, last_offset: last.offset } : {}),
      });
    };
    const done = (call: Call, id?: string): Promise<Outcome> => {
      say(call);
      return Promise.resolve({ type: "done", ...(id === undefined ? {} : { id }) });
    };
    return {
      create: (key, call) => done(call, `shadow.${++this.made}:${key}`),
      repeat: (call) => done(call),
      once: (call) => done(call),
      aside: (call, _generation, wanted) => (wanted() ? done(call) : Promise.resolve({ type: "done" })),
      apart: () => done({ method: "files.getUploadURLExternal", args: {} }, `shadow.file.${++this.made}`),
    };
  }
}
