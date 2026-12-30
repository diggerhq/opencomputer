// The feed (design 029, S4): what the Computer hands the thread writer of one session, turned into what a `Show`
// folds. Three things come in, none of them awaited by whoever sends it:
// - `events`: a journal batch, beside its append and before the log has acknowledged it;
// - `committed`: the log holds everything up to a seq (at least once, possibly late, possibly alone);
// - `deltas`: live text, lossy, each after the event its writer had last written (`afterSeq`).
//
// Acting before the acknowledgement. An early batch is folded at once, so text reaches Slack without waiting for the
// log, but only calls that extend or close a reply that already exists go out early (`early`). Every other call
// waits, in order, until the log holds the event that caused it. What was folded early is not kept: `keep` stores
// the fold only when the log holds all of it, which also means no block is open, since a block's live text is in
// the log only once the block's own event is. A batch said again with other events under the same seqs, or early
// events the log never comes to hold, end this Show: another begins from what was kept and reads the log, and its
// `woken` writes each open message whole, so Slack ends holding what the log holds.
//
// The log alone holds the order, and its epoch can change under the feed (a recovery: another writer's log, which
// may have replaced events from some seq on). So the place the fold is at is a seq and the epoch it was read in,
// and a later epoch is taken only from a read of the log asked with that place: the log answers with what follows
// it, or that it no longer has it (`reset`). Events and deltas of an epoch the log has not answered in are dropped.
//
// When the log no longer has what was kept (`reset` to a place before it), nothing this fold shows can be told
// from what the log holds now. Every message it has open is closed with the text that was kept (the fold's `left`): its stream is
// stopped and nothing is written to it. Then a fold that has seen nothing begins at the place the log still has.
//
// An object that begins from what was stored (`woke`) reads the log once, without being told that the log holds
// more: what was said while no object was there is said to nobody again, and the next event may be a turn away.
//
// An object that is evicted inside a block comes back without that block's text so far. Its open message is left
// as it was until the block is whole (the fold's `woken` with `hold`): what a person has read does not get shorter.
//
// Nothing is stored in an event that sends text: a write holds the object's outgoing calls until it is durable.

import { read, reader, type Reader, type Reported } from "../../../../../computer/contracts/slack/journal-records.js";
import type { Block } from "../../../../../computer/contracts/slack/message-writer.js";
import { NOT_SENT } from "../../../../../computer/contracts/slack/message-writer.js";
import { held, show, unmarked, type Held } from "../../../../../computer/contracts/slack/silent.js";
import { seen, words, type Call } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { Outcome } from "../../durable/dispatch.js";
import type { Whose } from "./asked.js";
import { Show, type Saved } from "./show.js";

/** A place in the log: a seq, and the epoch it was read in. */
export interface At {
  epoch: number;
  seq: number;
}

/** A journal event, as far as the feed reads it. */
export interface FedEvent extends Reported {
  id: string;
  seq: number;
}

/** A live delta (the host's `Delta9`). */
export interface FedDelta extends Reported {
  offset?: number;
  whole?: boolean;
  afterSeq?: number;
}

/** What is stored, in one commit: plain data. Everything in it is in the log up to `cursor`. */
export interface Kept {
  epoch: number;
  cursor: number;
  saved: Saved;
  reader: Reader;
  /**
   * Folds that were given up and have not closed all their messages yet (`leave`), each as its Show stood: the
   * closing text and the calls that were out. An object that wakes closes them from here.
   */
  owed?: Saved[];
}

/** A message that is written again with less text than was sent of it: characters before and after. */
export interface Shortened {
  message: string;
  from: number;
  to: number;
}

export interface FeedOptions {
  /** Count inputs while a bot DM is waiting for its root. */
  account?(event: FedEvent | FedDelta): void;
  /** Send a call and say how it ended: to Slack under the generation that holds the thread, or to nobody (shadow). `whose`: a bot's (asked.ts). */
  send(call: Call, whose?: Whose): Promise<Outcome>;
  /**
   * The log's events after a place in it, in order, and the epoch the log is in. The place is a seq and the epoch it
   * was read in (the session log's events cursor): a later epoch may have replaced events from some seq on, and only
   * the log can tell whether the place is below that. `reset` when it is not, or is past the log's end: the place
   * the log still has (the last seq a reader of the old epoch shares with it).
   */
  log(after: At): Promise<{ epoch: number; events: FedEvent[]; more: boolean } | { reset: At }>;
  /**
   * Store `kept`. Synchronous: one transaction. `level`: nothing of it is running, no call is out and none is owed,
   * so everything this feed asked for has ended (the dispatch's `level`, in the same write).
   */
  keep(kept: Kept, level: boolean): void;
  /**
   * A fold that has seen nothing, for when the log no longer has the place the kept one stood at. It begins at
   * `at`, and what it makes must not be what the fold before it made: its keys say so (the fold's `from`).
   */
  fresh(at: At): Saved;
  refused?: (id: string, reason: "no_renderer" | "render_failed") => void;
  /** A card's spec as Slack shows it. */
  card?: (spec: unknown) => { text: string; blocks: Block[] };
  /**
   * Begun from what an earlier object stored, not at the session's `open`: the log is read once now. Not at `open`,
   * where nothing can have been missed and a read would hold back the first batch said early.
   */
  woke?: boolean;
  /**
   * The feed ended a Show and began again from the log, and why. `shortened`: the messages a person may see get
   * shorter by it, text the log did not come to hold. The one case where shown text is taken back (design 029).
   */
  restarted?(why: "resent" | "epoch" | "unheld" | "reset", shortened: Shortened[]): void;
  /**
   * The log turned under messages that were open in what was kept. Counted, an upper bound of the messages that
   * show, for a moment or for good, what the log does not hold:
   * - `epoch`: an object that woke found the log in a later epoch, still holding what was kept. Each may get
   *   shorter, by text the object before it showed and the log did not come to hold. Whether it did is not kept
   *   (that would be a write for each flush).
   * - `reset`: the log replaced events below what was kept, and the fold was given up. Each is closed with the text
   *   that was kept, and some of that may be of the replaced events: at most one flush of a stream, or what an
   *   edit-mode message took since its last write.
   * - any restart (`restarted`'s `why`), for a message made since the keep (closed as it stands): if the fold that
   *   begins again makes a message of the same name, the dispatch answers with the earlier one and it is written
   *   whole from the log, without the text the log does not hold. Whether it will is not known when it begins.
   */
  turned?(why: "resent" | "epoch" | "unheld" | "reset", open: string[]): void;
  /**
   * An object that woke has read the log to its end: its folds hold all the log does. `ts`: the messages they have
   * in Slack; `keys`: those they are making, under the names their calls go by. A stream in Slack that is none of
   * them was begun on an event the log did not come to hold, by the object before this one: the caller's to stop.
   */
  reached?(known: { keys: string[]; ts: string[]; busy: boolean }): void;
  now?: () => number;
}

/** Early events the log has not acknowledged after this long are asked about. */
export const UNHELD_AFTER_MS = 10_000;
/** How many times, before what was folded early is dropped. */
const UNHELD_ASKS = 3;
/** A read of the log that failed or came back short of what the log said it holds is tried again after this long, doubling to the most. */
export const READ_AGAIN_MS = 1_000;
const READ_AGAIN_MOST_MS = 30_000;
/** Deltas held for an event that has not come, at most. */
const HELD_MAX = 2_000;

/** Status and native stream writes may leave before the log acknowledges the event. */
const early = (call: Call) => call.to === "session" || (call.to === "message" && (call.intent.op === "start" || call.intent.op === "append" || call.intent.op === "stop"));
/** A call that carries streamed text. */
const text = (call: Call) => call.to === "message" && (call.intent.op === "start" || call.intent.op === "append" || call.intent.op === "stop");

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** The messages whose first write is out in `saved`. */
const begins = (saved: Saved): string[] => saved.calls.flatMap((c) => (c.to === "message" && (c.intent.op === "start" || c.intent.op === "post") ? [c.message] : []));
/** The messages `saved` has in Slack, or is making there. */
const made = (saved: Saved): string[] => [...seen(saved.fold).map((m) => m.message), ...begins(saved)];

export class Feed {
  private show: Show;
  private r: Reader;
  /** The open blocks' lengths so far, as their deltas count them. */
  private blocks: Record<string, number> = {};
  /** The epoch the log last answered in for the place the fold is at: `applied` is a place in the log of this epoch. */
  private epoch: number;
  /** The highest place the log said it holds (`committed`), in any epoch. */
  private want: At;
  /** Live text from before this seq is of a block or a turn that ended, or of a block this state never had: dropped. */
  private floor: number;
  /** The last seq folded, and the last the log is known to hold. */
  private applied: number;
  private held: number;
  /** Folded and not yet acknowledged: seq to event id. */
  private readonly ahead = new Map<number, string>();
  /** Deltas whose event has not come. */
  private waiting: FedDelta[] = [];
  /** Calls that wait for the log, in order, each with the seq it waits for. */
  private queue: { call: Call; after: number; go: () => void; drop: () => void }[] = [];
  /** Blocks that ended: a delta of theirs that comes late is dropped. */
  private ended = new Set<string>();
  private kept: string;
  /** The calls that are out in what is kept, by number. */
  private keptOut = new Set<number>();
  private dirty = false;
  private sentText = false;
  private depth = 0;
  private reading: Promise<void> | undefined;
  private late: ReturnType<typeof setTimeout> | undefined;
  private asks = 0;
  private again: ReturnType<typeof setTimeout> | undefined;
  private wait = READ_AGAIN_MS;
  /** Rises with each Show: a call of an earlier one is not sent, and its answer is not heard. */
  private life = 0;
  /** Of an object that woke, until the log first answers: the messages open in what was kept. */
  private open: string[] = [];
  /**
   * Of an object that woke, until its first read has the log's end: what it folds was said to the object before it,
   * which may have shown live text of a block after it. Such an event does not end the fold's hold (`old`).
   */
  private back = false;
  /** A given-up fold said a turn's status that the fold standing since did not know: that turn. */
  private thinking: { whose?: Whose } | undefined;
  /** Shows that were given up (`leave`): each still closes the messages it has open, and hears how. */
  private readonly left = new Set<number>();
  /** Those Shows, by life. One with a call out is owed: kept with the fold, so an object that wakes closes what it did not. */
  private readonly gone = new Map<number, Show>();
  /** Set by `retire`: nothing is folded, read or stored any more, and `closed` is told when no close is out. */
  private over = false;
  private closed: (() => void) | undefined;
  private readonly now: () => number;
  /** When the log last said what it holds (`committed`); never, for an object that woke. */
  private heard = Number.NEGATIVE_INFINITY;

  constructor(
    kept: Kept,
    private readonly o: FeedOptions,
  ) {
    this.now = o.now ?? Date.now;
    this.kept = this.keeping(kept);
    ({ epoch: this.epoch, reader: this.r } = clone(kept));
    this.applied = this.held = this.floor = kept.cursor;
    this.want = { epoch: kept.epoch, seq: kept.cursor };
    // Begun from what an earlier object kept: text of an open block may be in Slack that this state lacks.
    // What a Show that was given up still owed, first: its Show is gone with the object that had it.
    for (const owed of clone(kept).owed ?? []) this.close(owed);
    this.show = this.begin(clone(kept.saved), true);
    if (!o.woke) return;
    this.open = seen(kept.saved.fold).flatMap((m) => (m.open ? [m.message] : []));
    this.back = true;
    void this.catchUp();
  }

  /**
   * Where the text the fold has shown ends: the block, and how many of its characters were shown so far. For what a
   * call's text covers. Shown, not heard: the unit of the runner's own stamp (text-source.ts), so the two can pair.
   */
  private at: { item: string; offset: number } | undefined;
  private first: { item: string; offset: number } | undefined;
  /** The open blocks' text as the fold filters it (silent.ts): what it holds back is not shown yet. */
  private texts: Record<string, { held: Held; shown: number }> = {};

  private mark(item: string, from: number, to: number) {
    this.first ??= this.at ?? { item, offset: from };
    this.at = { item, offset: to };
  }

  /** The next piece of a block the fold streams, before the reader has it. Nothing shown names nothing. */
  private count(id: string, text: string, end = false) {
    let b = this.texts[id];
    if (!b) {
      b = this.texts[id] = { held: held(), shown: 0 };
      // An object that woke inside the block: the reader kept what was said of it.
      if (this.r.text === id) b.shown = show(b.held, this.r.said).length;
    }
    const kept = show(b.held, text, end).length;
    if (kept) this.mark(id, b.shown, (b.shown += kept));
  }

  /** A block's end, as `read` and the fold will take it: its tail, the block whole where every delta was lost, or text that never streamed. */
  private whole(id: string, whole: string) {
    const r = this.r;
    if (r.text) this.count(r.text, whole.startsWith(r.said) && whole.length > r.said.length ? whole.slice(r.said.length) : "", true);
    else if (r.streams && whole) this.count(id, whole, true);
    else if (!this.show.saved().fold.turn.streamed) {
      const shown = unmarked(whole).length;
      if (shown) this.mark(id, 0, shown);
    }
    delete this.texts[r.text ?? id];
    delete this.texts[id];
  }

  /** The next call can carry the tail of one block and the start of another. */
  textSpan(chars: number) {
    const last = this.at;
    let first = this.first ?? last;
    this.first = undefined;
    // The boundary adds two line breaks outside both offsets. If the entire
    // write fits in the new block, no part of that boundary was carried here.
    if (last && first?.item !== last.item && chars <= last.offset) first = { item: last.item, offset: 0 };
    return { first, last };
  }


  /** The epoch and seq the stored state stands at. */
  get cursor(): At {
    const k = JSON.parse(this.kept) as Kept;
    return { epoch: k.epoch, seq: k.cursor };
  }

  /** A journal batch, before the log has acknowledged it. */
  events(epoch: number, events: FedEvent[]): void {
    if (epoch !== this.epoch) return; // the log binds an epoch (`committed`); until then it decides
    this.event(() => {
      for (const e of events) {
        if (e.seq <= this.applied) {
          const was = this.ahead.get(e.seq);
          if (was !== undefined && was !== e.id) return void this.restart("resent");
          continue;
        }
        if (e.seq !== this.applied + 1 || this.reading) break; // not what follows: the log gives it
        this.ahead.set(e.seq, e.id);
        this.fold(e);
      }
      this.watch();
    });
  }

  /** The log holds everything up to `seq` of `epoch`. */
  committed(epoch: number, seq: number): void {
    if (epoch < this.epoch) return;
    this.heard = this.now();
    this.event(() => {
      if (epoch > this.want.epoch || (epoch === this.want.epoch && seq > this.want.seq)) this.want = { epoch, seq };
      if (epoch > this.epoch) return this.rebind();
      if (seq <= this.held) return;
      this.held = seq;
      for (const k of this.ahead.keys()) if (k <= seq) this.ahead.delete(k);
      this.asks = 0;
      this.watch();
      if (seq > this.applied) void this.catchUp();
      else this.dirty = true;
      this.release();
    });
  }

  /**
   * Ask the log what it holds past the fold, whether or not anybody said so: the catch-up for a `committed` that
   * never came, or for events that never did (design 029 S4, "Catch-up"). Not asked while the log's own word is
   * newer than `fresh` ms: then it is not behind, or a read is already wanted. Answers where the fold stands after,
   * and whether a turn runs in it.
   */
  async reread(fresh: number): Promise<{ seq: number; busy: boolean }> {
    if (!(this.now() - this.heard < fresh)) await this.catchUp();
    return this.stands;
  }

  /** When the log's own word (`committed`) was last heard by this object; -Infinity for one that woke and has heard none. */
  get heardAt(): number {
    return this.heard;
  }

  /** The turn the fold is in or was last in, as the log names it (the public `tn_` id); undefined before the first. */
  get turn(): string | undefined {
    return this.show.saved().fold.turn.id || undefined;
  }

  /** The last seq folded, and whether a turn runs. */
  get stands(): { seq: number; busy: boolean } {
    return { seq: this.applied, busy: this.show.saved().fold.busy };
  }

  /** Live text. */
  deltas(epoch: number, deltas: FedDelta[]): void {
    if (epoch !== this.epoch) return;
    this.event(() => {
      if (this.o.account) for (const delta of deltas) this.o.account(delta);
      this.waiting.push(...deltas);
      if (this.waiting.length > HELD_MAX) this.waiting.splice(0, this.waiting.length - HELD_MAX);
      this.drain();
    });
  }

  /**
   * The session is deleted. Every message the feed has open is closed as it stands: a stream is stopped with nothing
   * added, so Slack keeps the text it shows, and text that was not sent is dropped. Nothing else of the feed acts
   * from here on. Resolves when no close is out; the calls go where every call goes, and are tried as every call is.
   */
  retire(): Promise<void> {
    this.over = true;
    clearTimeout(this.late);
    clearTimeout(this.again);
    this.leave({});
    // A read of the log that is out brings nothing.
    this.life += 1;
    return new Promise((resolve) => {
      this.closed = resolve;
      this.settle();
    });
  }

  /** Nothing of this feed acts after this. */
  end(): void {
    this.life += 1;
    this.left.clear();
    this.gone.clear();
    this.closed?.();
    this.show.end();
    clearTimeout(this.late);
    clearTimeout(this.again);
  }

  /** One event of the object: whatever it folds, the fold is stored at its end at most once. */
  private event(run: () => void): void {
    this.depth += 1;
    try {
      run();
    } finally {
      this.depth -= 1;
      this.settle();
    }
  }

  // ---- folding ----

  private begin(saved: Saved, hold = false): Show {
    const life = ++this.life;
    return new Show(saved, {
      hold,
      send: (call, whose) => this.send(call, life, whose),
      // One that was given up still says so: the answer of its last close is what takes it out of what is kept.
      gave: () => (life === this.life || this.left.has(life)) && this.settle(),
      now: this.now,
    });
  }

  private fold(e: FedEvent): void {
    this.o.account?.(e);
    this.applied = e.seq;
    const d = e.data as { blockId?: string } | null;
    if (e.type === "message.received" && e.turnId !== this.turn) this.first = this.at = undefined;
    if ((e.type === "message.completed" || e.type === "reasoning.completed") && d?.blockId) {
      // Its event has the block whole: text a lost delta left out is shown from it, so live text ends at its end.
      const whole = (d as { text?: unknown }).text;
      if (e.type === "message.completed" && typeof whole === "string") this.whole(d.blockId, whole);
      delete this.blocks[d.blockId];
      this.ended.add(d.blockId);
    }
    if (e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.cancelled") {
      // A turn that ends inside a block: the fold shows what it held back.
      if (this.r.text) this.count(this.r.text, "", true);
      this.texts = {};
      this.ended.clear();
      this.blocks = {};
      this.floor = e.seq;
    }
    let inputs: ReturnType<typeof read> = [];
    try {
      inputs = read(this.r, e, this.o.card ? { card: this.o.card } : {});
    } catch (error) {
      if (e.type !== "card.posted" || !this.o.refused) throw error;
      const id = (e.data as { card?: { id?: unknown } } | null)?.card?.id;
      this.o.refused(typeof id === "string" ? id : "unknown", this.o.card ? "render_failed" : "no_renderer");
    }
    for (const input of inputs) this.show.give(this.back && input.type === "record" ? { ...input, old: true } : input);
    this.drain();
  }

  /** The deltas whose event has been folded, in the order they came. One that waits holds back no other block's. */
  private drain(): void {
    if (this.waiting.length === 0) return;
    const waiting = this.waiting;
    this.waiting = [];
    const still: FedDelta[] = [];
    for (const d of waiting) {
      if ((d.afterSeq ?? 0) > this.applied) still.push(d);
      else this.live(d);
    }
    // `live` folds no event, so nothing was added meanwhile.
    this.waiting = still;
  }

  private live(d: FedDelta): void {
    // Said before a turn's end that is folded, or before the place this state was kept at: late, or said again.
    if (d.afterSeq !== undefined && d.afterSeq < this.floor) return;
    const data = d.data as { blockId?: string; text?: string } | null;
    const id = data?.blockId;
    if (id !== undefined && typeof data?.text === "string" && d.offset !== undefined) {
      // Text is taken only where it continues what is held; what a lost delta left out comes with the block's end.
      if (this.ended.has(id)) return;
      const have = this.blocks[id] ?? 0;
      if (d.offset > have) return;
      const rest = data.text.slice(have - d.offset);
      if (!rest) return;
      this.blocks[id] = have + rest.length;
      if (d.type === "message.delta") this.count(id, rest);
      d = { ...d, data: { ...data, text: rest } };
    }
    for (const input of read(this.r, d, {})) this.show.give(input);
  }

  // ---- calls ----

  /** `whose` is told as the call is made: one that waits for the log goes out when another turn may run. */
  private send(call: Call, life: number, whose?: Whose): Promise<Outcome> {
    // A Show that was given up waits for nothing: what it still sends ends a stream.
    if (this.left.has(life)) return this.out(call, life, whose);
    if (this.queue.length === 0 && (this.applied <= this.held || early(call))) return this.out(call, life, whose);
    return new Promise((resolve) => this.queue.push({ call, after: this.applied, go: () => resolve(this.out(call, life, whose)), drop: () => resolve({ type: "failed", code: NOT_SENT }) }));
  }

  private out(call: Call, life: number, whose?: Whose): Promise<Outcome> {
    if (text(call)) this.sentText = true;
    return this.o.send(call, whose).then((outcome) => {
      // A Show that was given up hears how its closes ended. What it owes changed: said with the next store.
      if (this.left.has(life)) {
        // The thread is another's by now: its messages are not this Show's to close, and nothing is owed.
        this.dirty = true;
        if (outcome.type !== "stale") return outcome;
        // Its Show hears no more of it and gives nothing, so it is said here.
        this.gone.delete(life);
        this.settle();
        return outcome;
      }
      // A Show that ended hears nothing more.
      if (life !== this.life) return new Promise<Outcome>(() => {});
      // What a call made is worth keeping: the fold that knows it. So is the answer of a call that what is kept says
      // is out (a turn's last stop): an object that wakes would take it as lost, and stop and write the message again.
      // The store is the next one that may happen, never in an event that sends text (`settle`).
      if ((outcome.type === "done" && outcome.id !== undefined) || this.keptOut.has(call.n)) this.dirty = true;
      return outcome;
    });
  }

  /** Send what waited for the log, as far as the log has come. */
  private release(): void {
    for (let next = this.queue[0]; next && (next.after <= this.held || early(next.call)); next = this.queue[0]) {
      this.queue.shift();
      next.go();
    }
  }

  // ---- keeping ----

  /** The end of an event: store the fold, unless the event sent text or the log does not hold all of it yet. */
  private settle(): void {
    if (this.depth > 0) return;
    if (this.over) return void (this.owes().owed || this.closed?.());
    const sent = this.sentText;
    this.sentText = false;
    if (sent || !this.dirty || this.applied > this.held || this.queue.length || this.reading) return;
    for (const _ in this.blocks) return; // live text the log does not hold yet
    const kept: Kept = { epoch: this.epoch, cursor: this.applied, saved: this.show.saved(), reader: this.r, ...this.owes() };
    this.kept = this.keeping(kept);
    this.dirty = false;
    const fold = kept.saved.fold;
    this.o.keep(JSON.parse(this.kept) as Kept, !this.moreCommitted() && !kept.owed && kept.saved.calls.length === 0 && !fold.busy && fold.closer.length === 0);
  }

  private keeping(kept: Kept): string {
    this.keptOut = new Set(kept.saved.calls.map((c) => c.n));
    return JSON.stringify(kept);
  }

  // ---- the log ----

  /** Read the log forward from what is folded, until it has no more. */
  private catchUp(): Promise<void> {
    if (this.over) return Promise.resolve();
    if (this.reading) return this.reading;
    const life = this.life;
    const run = async () => {
      for (;;) {
        const page = await this.o.log({ epoch: this.epoch, seq: this.applied });
        if (life !== this.life) return;
        const open = this.open;
        this.open = [];
        // A reset answers a place below the one asked for, and this object's first read asks for the one kept:
        // the fold is given up, and its messages are closed with the text that was kept.
        if ("reset" in page) return this.reset(page.reset);
        if (open.length && page.epoch > this.epoch) this.o.turned?.("epoch", open);
        this.event(() => {
          // The log answered for this place: it is a place in the log's epoch too.
          if (page.epoch > this.epoch) {
            this.epoch = page.epoch;
            this.dirty = true;
          }
          for (const e of page.events) {
            if (e.seq <= this.applied) continue;
            this.held = Math.max(this.held, e.seq);
            this.ahead.delete(e.seq);
            this.fold(e);
          }
          if (page.events.length) this.dirty = true;
        });
        // A newer commit can arrive while this snapshot is in flight. Its stream is not a stray.
        if (!page.more) {
          if (this.moreCommitted()) return; // behind() takes the next read
          this.rest();
          return this.reach();
        }
      }
    };
    const from = { epoch: this.epoch, seq: this.applied };
    const reading = (this.reading = run()
      .catch(() => undefined)
      .then(() => {
        if (this.reading !== reading) return;
        this.reading = undefined;
        this.event(() => this.release());
        this.behind(this.epoch !== from.epoch || this.applied !== from.seq);
      }));
    return reading;
  }

  /**
   * The log's end, after a fold that was in a turn was given up for one that is in none. If the log holds no such
   * turn (it refused the event, or the host never sent it), nothing else would end the "thinking" that turn began.
   */
  private rest(): void {
    if (!this.thinking) return;
    const { whose } = this.thinking;
    this.thinking = undefined;
    if (!this.show.saved().fold.busy) void this.o.send({ n: 0, to: "session", status: "active" }, whose); // no fold's call: no Show hears its answer
  }

  /** The read has the log's end. The first one of an object that woke says what its folds know of Slack by now. */
  private reach(): void {
    if (!this.back) return;
    this.back = false;
    const all = [this.show, ...this.gone.values()].map((show) => show.saved());
    this.o.reached?.({
      keys: all.flatMap((saved) => saved.calls.flatMap((c) => (c.to === "message" && (c.intent.op === "start" || c.intent.op === "post") ? [c.key ?? c.message] : []))),
      ts: all.flatMap((saved) => seen(saved.fold).map((m) => m.ts)),
      busy: this.show.saved().fold.busy,
    });
  }

  private moreCommitted(): boolean {
    return this.want.epoch > this.epoch || (this.want.epoch === this.epoch && this.want.seq > this.applied);
  }

  /**
   * After a read: the log said it holds more than was read (a `committed` that came while the read was out, or a
   * read that failed). Nothing else would ask again before the session's next event, which may be a turn away.
   */
  private behind(moved: boolean): void {
    clearTimeout(this.again);
    this.again = undefined;
    if (moved) this.wait = READ_AGAIN_MS;
    if (!this.moreCommitted()) return;
    if (moved) return void this.catchUp();
    this.again = setTimeout(() => {
      this.again = undefined;
      void this.catchUp();
    }, this.wait);
    this.wait = Math.min(this.wait * 2, READ_AGAIN_MOST_MS);
  }

  /** While something folded early is not acknowledged, ask the log about it after a while. */
  private watch(): void {
    if (this.ahead.size === 0) {
      clearTimeout(this.late);
      this.late = undefined;
    } else this.late ??= setTimeout(() => void this.unheld(), UNHELD_AFTER_MS);
  }

  private async unheld(): Promise<void> {
    this.late = undefined;
    const life = this.life;
    const from = Math.min(...this.ahead.keys()) - 1;
    const page = await this.o.log({ epoch: this.epoch, seq: from }).catch(() => undefined);
    if (life !== this.life || this.ahead.size === 0) return;
    if (page && "reset" in page) return this.reset(page.reset);
    this.event(() => {
      if (page && page.epoch > this.epoch) return this.rebind();
      for (const e of page?.events ?? []) {
        const was = this.ahead.get(e.seq);
        if (was === undefined) continue;
        if (was !== e.id) return void this.restart("resent");
        this.ahead.delete(e.seq);
        this.held = Math.max(this.held, e.seq);
        this.dirty = true;
      }
      if (this.ahead.size === 0) return this.release();
      // Late is not lost: the host sends a batch again until the log has it. Past that, the log decides.
      if (page && ++this.asks >= UNHELD_ASKS) return void this.restart("unheld");
      this.watch();
    });
  }

  /**
   * The log is in a later epoch: another writer's. Nothing folded early is in it, and it may have replaced events
   * this fold took from the log: the read says so (`reset`), asked with the epoch this place was read in.
   */
  private rebind(): void {
    if (this.ahead.size || this.queue.length) void this.restart("epoch");
    else void this.catchUp();
  }

  /** Drop what was folded since the last keep, and fold the log from there. */
  private restart(why: "resent" | "epoch" | "unheld" | "reset"): Promise<void> {
    const kept = JSON.parse(this.kept) as Kept;
    const to = new Map(seen(kept.saved.fold).map((m) => [m.message, m.text]));
    const now = this.show.saved();
    // A message Slack has that what was kept does not know. The fold that begins from there cannot write it back to
    // what the log holds, nor end its stream: it would stay as it is, streaming, for good.
    const had = made(kept.saved);
    const unknown = made(now).filter((m) => !had.includes(m));
    const shortened = seen(now.fold).flatMap((m) => (!unknown.includes(m.message) && (to.get(m.message) ?? 0) < m.text ? [{ message: m.message, from: m.text, to: to.get(m.message) ?? 0 }] : []));
    this.o.restarted?.(why, shortened);
    if (unknown.length) this.o.turned?.(why, unknown);
    // So the Show is given up, and closes what it has open as it stands. A message that was kept is closed too, and
    // then written whole by the Show that begins: a stop of a stream that has ended changes nothing.
    if (unknown.length) this.leave({});
    // The status it said is not known to what was kept either, and no close takes a status back.
    if (now.fold.busy && !kept.saved.fold.busy) this.thinking = thought(now);
    this.stand(kept);
    // What the given-up Show still owes is stored with the next store, for an object that wakes before it has closed.
    if (unknown.length) this.dirty = true;
    return this.catchUp();
  }

  /**
   * The log no longer has the place that was asked for; `at` is the place it still has. What was kept at or below
   * it is still the log's: begin again from that. What was kept past it holds events the log replaced: begin with
   * nothing at `at`, so that every event the log has after it is folded.
   */
  private reset(at: At): void {
    const was = JSON.parse(this.kept) as Kept;
    if (was.cursor <= at.seq && was.epoch <= at.epoch) {
      // What was kept is a place in the log's epoch too. Asked again in the old one, a log that answers with the
      // very place that was kept would be asked for ever.
      if (was.epoch < at.epoch) this.kept = this.keeping({ ...was, epoch: at.epoch });
      return void this.restart("reset");
    }
    this.o.restarted?.("reset", []);
    // Its open messages are closed with the text that was kept, and some of that may be of events the log replaced.
    // One whose first write was out when it was kept is open as well.
    const open = [...new Set([...seen(was.saved.fold).flatMap((m) => (m.open ? [m.message] : [])), ...begins(was.saved)])];
    if (open.length) this.o.turned?.("reset", open);
    const now = this.show.saved();
    if (now.fold.busy) this.thinking = thought(now);
    this.leave();
    const kept: Kept = { ...begun(this.o.fresh(at), at), ...this.owes() };
    this.kept = this.keeping(kept);
    this.stand(kept);
    this.dirty = true;
    void this.catchUp();
  }

  /**
   * Give the Show up: it closes every message it has open, before another Show sends anything. `text`: how much of
   * each message's text the close may still carry (the fold's `left`). By default what was kept, which is the most
   * the log may still hold: text folded since is of events it replaced, or never took. `{}`: none, so each message is
   * closed as it stands. Its calls that are out are still heard, since a stream can be stopped only after them; those
   * that waited for the log were never sent. Until it has closed them all it is owed (`owes`).
   */
  private leave(text: Record<string, number> = words((JSON.parse(this.kept) as Kept).saved.fold)): void {
    this.left.add(this.life);
    this.gone.set(this.life, this.show);
    const queue = this.queue;
    this.queue = [];
    this.show.give({ type: "left", text });
    for (const q of queue) q.drop();
    this.dirty = true;
  }

  /**
   * The Shows that were given up and still have a call out, as they stand: stored with the fold in the write that
   * would happen anyway, and gone from it in a later one. A given-up fold asks for the next close in the answer of
   * the one before, so one with no call out has closed everything.
   */
  private owes(): { owed?: Saved[] } {
    const owed: Saved[] = [];
    for (const [life, show] of this.gone) {
      const saved = show.saved();
      if (saved.calls.length) owed.push(saved);
      else this.gone.delete(life);
    }
    return owed.length ? { owed } : {};
  }

  /** Close what a fold that was given up did not: the object that had its Show is gone. Its calls wait for nothing. */
  private close(owed: Saved): void {
    const life = ++this.life;
    this.left.add(life);
    this.gone.set(life, new Show(owed, { send: (call, whose) => this.send(call, life, whose), gave: () => this.settle(), now: this.now }));
  }

  /** Begin a Show from `kept`; the one before it sends and hears nothing more, unless it was given up (`leave`). */
  private stand(kept: Kept): void {
    this.show.end();
    clearTimeout(this.late);
    this.late = undefined;
    clearTimeout(this.again);
    this.again = undefined;
    this.r = kept.reader;
    this.blocks = {};
    this.epoch = kept.epoch;
    this.applied = this.held = this.floor = kept.cursor;
    this.ahead.clear();
    this.queue = [];
    this.waiting = [];
    this.ended.clear();
    this.asks = 0;
    this.dirty = false;
    this.reading = undefined;
    this.show = this.begin(clone(kept.saved));
  }
}

/** Whose turn the session was last said to work for. */
const thought = ({ turns }: Saved): { whose?: Whose } => (turns?.said ? { whose: { turn: turns.said.turn } } : {});

/** What is kept before anything is folded: a fold, and the place in the log it starts after. */
export const begun = (saved: Saved, at: At): Kept => ({ epoch: at.epoch, cursor: at.seq, saved, reader: reader() });
