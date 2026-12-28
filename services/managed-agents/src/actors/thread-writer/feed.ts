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
// the log only once the block's own event is. A batch said again with other events under the same seqs, a newer
// epoch, or early events the log never comes to hold, end this Show: another begins from what was kept and reads
// the log, and its `woken` writes each open message whole, so Slack ends holding what the log holds.
//
// The price: an object that is evicted inside a block comes back without that block's text so far. The message
// shows what the log holds until the block's event, or a delta that carries the block whole, brings the rest.
//
// Nothing is stored in an event that sends text: a write holds the object's outgoing calls until it is durable.

import { read, reader, type Reader, type Reported } from "../../../../../computer/contracts/slack/journal-records.js";
import type { Block } from "../../../../../computer/contracts/slack/message-writer.js";
import type { Call } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { Outcome } from "../../durable/dispatch.js";
import { Show, type Saved } from "./show.js";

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
}

export interface FeedOptions {
  /** Send a call and say how it ended: to Slack under the generation that holds the thread, or to nobody (shadow). */
  send(call: Call): Promise<Outcome>;
  /** The log's events after `after`, in order, and the epoch they are in; `reset` when the log no longer has that place. */
  log(after: number): Promise<{ epoch: number; events: FedEvent[]; more: boolean } | "reset">;
  /** Store `kept`. Synchronous: one transaction. */
  keep(kept: Kept): void;
  /** A fold that has seen nothing, for when the log no longer has the place the kept one stood at. */
  fresh(): Saved;
  /** A card's spec as Slack shows it. */
  card?: (spec: unknown) => { text: string; blocks: Block[] };
  /** The feed ended a Show and began again from the log, and why. */
  restarted?(why: "resent" | "epoch" | "unheld" | "reset"): void;
  now?: () => number;
}

/** Early events the log has not acknowledged after this long are asked about. */
export const UNHELD_AFTER_MS = 10_000;
/** How many times, before what was folded early is dropped. */
const UNHELD_ASKS = 3;
/** Deltas held for an event that has not come, at most. */
const HELD_MAX = 2_000;

/** A call that only extends or closes a reply that exists: it makes no message, removes none and rewrites none. */
const early = (call: Call) => call.to === "message" && (call.intent.op === "append" || call.intent.op === "stop");
/** A call that carries streamed text. */
const text = (call: Call) => call.to === "message" && (call.intent.op === "start" || call.intent.op === "append" || call.intent.op === "stop");

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

export class Feed {
  private show: Show;
  private r: Reader;
  /** The open blocks' lengths so far, as their deltas count them. */
  private blocks: Record<string, number> = {};
  private epoch: number;
  /** The last seq folded, and the last the log is known to hold. */
  private applied: number;
  private held: number;
  /** Folded and not yet acknowledged: seq to event id. */
  private readonly ahead = new Map<number, string>();
  /** Deltas whose event has not come. */
  private waiting: FedDelta[] = [];
  /** Calls that wait for the log, in order, each with the seq it waits for. */
  private queue: { call: Call; after: number; go: () => void }[] = [];
  /** Blocks that ended: a delta of theirs that comes late is dropped. */
  private ended = new Set<string>();
  private kept: string;
  private dirty = false;
  private sentText = false;
  private depth = 0;
  private reading: Promise<void> | undefined;
  private late: ReturnType<typeof setTimeout> | undefined;
  private asks = 0;
  /** Rises with each Show: a call of an earlier one is not sent, and its answer is not heard. */
  private life = 0;
  private readonly now: () => number;

  constructor(
    kept: Kept,
    private readonly o: FeedOptions,
  ) {
    this.now = o.now ?? Date.now;
    this.kept = JSON.stringify(kept);
    ({ epoch: this.epoch, reader: this.r } = clone(kept));
    this.applied = this.held = kept.cursor;
    // Begun from what an earlier object kept: text of an open block may be in Slack that this state lacks.
    this.show = this.begin(clone(kept.saved), true);
  }

  /** The epoch and seq the stored state stands at. */
  get cursor(): { epoch: number; seq: number } {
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
        if (e.seq !== this.applied + 1 || this.reading) return; // not what follows: the log gives it
        this.ahead.set(e.seq, e.id);
        this.fold(e);
      }
      this.watch();
    });
  }

  /** The log holds everything up to `seq` of `epoch`. */
  committed(epoch: number, seq: number): void {
    if (epoch < this.epoch) return;
    this.event(() => {
      if (epoch > this.epoch) return this.rebind(epoch);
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

  /** Live text. */
  deltas(epoch: number, deltas: FedDelta[]): void {
    if (epoch !== this.epoch) return;
    this.event(() => {
      this.waiting.push(...deltas);
      if (this.waiting.length > HELD_MAX) this.waiting.splice(0, this.waiting.length - HELD_MAX);
      this.drain();
    });
  }

  /** Nothing of this feed acts after this. */
  end(): void {
    this.life += 1;
    this.show.end();
    clearTimeout(this.late);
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
      send: (call) => this.send(call, life),
      gave: () => life === this.life && this.settle(),
      now: this.now,
    });
  }

  private fold(e: FedEvent): void {
    this.applied = e.seq;
    const d = e.data as { blockId?: string } | null;
    if ((e.type === "message.completed" || e.type === "reasoning.completed") && d?.blockId) {
      delete this.blocks[d.blockId];
      this.ended.add(d.blockId);
    }
    if (e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.cancelled") {
      this.ended.clear();
      this.blocks = {};
    }
    for (const input of read(this.r, e, this.o.card ? { card: this.o.card } : {})) this.show.give(input);
    this.drain();
  }

  /** The deltas whose event has been folded, in the order they came. */
  private drain(): void {
    let n = 0;
    for (const d of this.waiting) {
      if ((d.afterSeq ?? 0) > this.applied) break;
      n += 1;
      this.live(d);
    }
    if (n) this.waiting.splice(0, n);
  }

  private live(d: FedDelta): void {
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
      d = { ...d, data: { ...data, text: rest } };
    }
    for (const input of read(this.r, d, {})) this.show.give(input);
  }

  // ---- calls ----

  private send(call: Call, life: number): Promise<Outcome> {
    if (life !== this.life) return new Promise(() => {});
    if (this.queue.length === 0 && (this.applied <= this.held || early(call))) return this.out(call, life);
    return new Promise((resolve) => this.queue.push({ call, after: this.applied, go: () => resolve(this.out(call, life)) }));
  }

  private out(call: Call, life: number): Promise<Outcome> {
    if (text(call)) this.sentText = true;
    return this.o.send(call).then((outcome) => {
      // A Show that ended hears nothing more.
      if (life !== this.life) return new Promise<Outcome>(() => {});
      // What a call made is worth keeping: the fold that knows it.
      if (outcome.type === "done" && outcome.id !== undefined) this.dirty = true;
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
    const sent = this.sentText;
    this.sentText = false;
    if (sent || !this.dirty || this.applied > this.held || this.queue.length || this.reading) return;
    for (const _ in this.blocks) return; // live text the log does not hold yet
    const kept: Kept = { epoch: this.epoch, cursor: this.applied, saved: this.show.saved(), reader: this.r };
    this.kept = JSON.stringify(kept);
    this.dirty = false;
    this.o.keep(JSON.parse(this.kept) as Kept);
  }

  // ---- the log ----

  /** Read the log forward from what is folded, until it has no more. */
  private catchUp(): Promise<void> {
    if (this.reading) return this.reading;
    const life = this.life;
    const run = async () => {
      for (;;) {
        const page = await this.o.log(this.applied);
        if (life !== this.life) return;
        if (page === "reset") return this.reset();
        if (page.epoch > this.epoch) {
          this.reading = undefined;
          return this.rebind(page.epoch);
        }
        this.event(() => {
          for (const e of page.events) {
            if (e.seq <= this.applied) continue;
            this.held = Math.max(this.held, e.seq);
            this.ahead.delete(e.seq);
            this.fold(e);
          }
          if (page.events.length) this.dirty = true;
        });
        if (!page.more) return;
      }
    };
    const reading = (this.reading = run()
      .catch(() => undefined) // the next `committed`, or the watch, reads again
      .then(() => {
        if (this.reading !== reading) return;
        this.reading = undefined;
        this.event(() => this.release());
      }));
    return reading;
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
    const page = await this.o.log(from).catch(() => undefined);
    if (life !== this.life || this.ahead.size === 0) return;
    if (page === "reset") return this.reset();
    this.event(() => {
      if (page && page.epoch > this.epoch) return this.rebind(page.epoch);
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

  /** The log is in a later epoch: another writer's. Nothing folded early is in it. */
  private rebind(epoch: number): void {
    this.epoch = epoch;
    if (this.ahead.size || this.queue.length) void this.restart("epoch");
    else void this.catchUp();
  }

  /** Drop what was folded since the last keep, and fold the log from there. */
  private restart(why: "resent" | "epoch" | "unheld"): Promise<void> {
    this.o.restarted?.(why);
    this.stand(JSON.parse(this.kept) as Kept);
    return this.catchUp();
  }

  /** The log no longer has the place the kept fold stood at: begin with nothing, where the log is known to be. */
  private reset(): void {
    this.o.restarted?.("reset");
    const kept = begun(this.o.fresh(), { epoch: this.epoch, seq: this.held });
    this.kept = JSON.stringify(kept);
    this.stand(kept);
    this.dirty = true;
  }

  /** Begin a Show from `kept`; the one before it sends and hears nothing more. */
  private stand(kept: Kept): void {
    this.show.end();
    clearTimeout(this.late);
    this.late = undefined;
    this.r = kept.reader;
    this.blocks = {};
    this.applied = this.held = kept.cursor;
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

/** What is kept before anything is folded: a fold, and the place in the log it starts after. */
export const begun = (saved: Saved, at: { epoch: number; seq: number }): Kept => ({ epoch: at.epoch, cursor: at.seq, saved, reader: reader() });
