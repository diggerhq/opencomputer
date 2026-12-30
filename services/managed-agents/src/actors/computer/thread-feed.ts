// What the Computer tells the thread writers of a session (design 029, S4): which session a Slack thread is about
// to show (`open`, at dispatch), the journal events on their way to the log (`events`, beside the append), that the
// log holds them (`committed`, at the append's answer) and the live text (`deltas`, beside Live's publish).
//
// Invariants:
// - Nothing here is waited for. Every call is handed to `waitUntil`; one that fails is said in a log line. The writer
//   makes up for each but one: a lost delta by the block's event, lost events by reading the log at the next
//   `committed`, a lost `committed` by the next one, and the last of a turn by the alarm its `open` armed, which
//   reads the log until the turn has ended. That alarm is why a failed `open` is the one call owed (`owe`): with it
//   lost, nothing would read the log.
// - A session with no Slack surface costs one map read per frame.
// - A writer is reached by its id alone (design 029, "a thread's writer is bound before anything can be said in it"):
//   the Computer claims it at the session's first dispatch (`bound`) and keeps the answer in the session's row. The
//   claim is asked beside the turn's start, never in front of it: until it answers nothing is fed. What the turn made
//   meanwhile is in the log past the place `open` names (the log's end at dispatch), and `open` is followed by the
//   last `committed` heard while the claim was out, so the writer reads it at once instead of at its alarm.
// - A turn is never fed to nobody. A claim that did not answer is owed like an `open` that failed, and asked again
//   within the turn; one claim is out per session, and a dispatch during it joins it. The place an `open` names is the
//   first the thread was not shown from: while an `open` of an earlier turn is still owed, a later one names that
//   turn's place, so the writer's first `open`, which is where its fold begins, never starts past a turn nobody saw.
//   A claim that answers null is not owed: the session holds no thread, and no writer shows it.
// - Live text heard while no writer is fed is kept, in memory and up to `LIVE_MOST` deltas, and said after the
//   `open` and before `committed` (the last turn's alone, and the last `LIVE_MOST` of it): the writer takes a delta only where it continues what it holds, and the log has no
//   text of a block before it ends, so text that began while the claim was out would stay blank until then. It is
//   kept past a claim that failed, until the owed one answers. Nothing reaches a writer before its `open`.
// - Calls to one writer leave in the order they were said: one stub per id is kept, and calls on a stub arrive
//   in order. A stub whose call failed is dropped, and the next call makes another.
// - Only the session's own place is told: the thread its runner writes to (`kind: "thread"`, its channel and ts), or
//   the place a published bot's conversation is, which Org names at `start` and the runner is never told of. A Slack
//   surface that is another thread (a child announced in its parent's channel) shows nothing of the session today, and
//   its writer hears nothing.
// - In a bot's place each turn says what it answers (`ThreadOpen.asked`), also one nobody wrote in Slack. A turn whose
//   `open` may not have arrived is told again by every later one until one has, in the order of their dispatches: with
//   one owed `open` per place, the last, a turn it replaced would else have no root. `ASKED_MOST` of them at the most.
// - `committed` is said only with what the log answered (its ack), never with what was sent to it.
// - The host sends live text only while someone watches the session (computer/src/host/delta-link.ts), and a writer is
//   a reader of it like a browser: the feed asks at a turn's `open`, also while the claim is out, and the watch holds
//   until the session is stopped (`stopped`). A frame of a session this object holds no watch for asks (it woke in
//   the middle of a turn, or the session was stopped and runs again): a map read and a compare per frame, no timer,
//   no write. The watch has an end only as a guard (`WATCH_MS`, far beyond any silence of a turn, renewed from a
//   frame in its second half): a host that never hears of the stop does not send for good.

import type { SessionFacts } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { CalvinDelta, CalvinJournalEvent } from "../../host-protocol/api-shapes.js";
import type { CalvinApiSurface } from "../../host-protocol/frames.js";
import type { CalvinSessionSpec } from "../../host-protocol/session.js";
import { ASKED_MOST, type AskedTurn, type SlackThread, type ThreadOpen, type ThreadWriterRpc } from "../thread-writer/contract.js";

/** Where a session is shown in Slack: the surface's id and its place. */
export interface Shown {
  id: string;
  thread: SlackThread;
}

/** What a turn of a published bot's conversation answers: the message it goes under, if any, and who wrote it (`AskedTurn`). */
export type Asked = Pick<AskedTurn, "root" | "person">;

type Writer = Pick<ThreadWriterRpc, "open" | "events" | "deltas" | "committed">;

export interface ThreadFeedDeps {
  organizationId(): string;
  /** The name of the machine this Computer is: where the writer reports what the thread could not show. */
  machine(): string;
  /** A writer by its id. */
  writer(id: string): Writer;
  /** The session's surfaces (`CalvinApiSurface[]` as JSON), its own thread, or its place as a published bot's conversation, and its writer's id, as its row has them, for an object that woke in the middle of a turn. */
  row(sessionId: string): { surfaces: string | null; own: Own | undefined; place?: Shown; writer: string | null } | undefined;
  /** For a session whose row has no writer: the claim of its thread's (first claim wins, everyone gets the stored id), or null when the session does not hold the thread. */
  bound(thread: SlackThread, sessionId: string): Promise<string | null>;
  /** The number of the session's next dispatch: above every one before it, also after a reset of the Computer. */
  dispatched(sessionId: string): number;
  /** The answered id, into the session's row. */
  keep(sessionId: string, writer: string): void;
  /** An `open` that was not said: the claim did not answer (`writer` null), or the writer did not take it. Said again until it is; one per surface, the last. */
  owe(sessionId: string, writer: string | null, open: ThreadOpen): void;
  /** An `open` reached the writer from the place the owed one names: that one is owed no more. */
  settled(sessionId: string, surfaceId: string): void;
  /** The `open` still owed for a surface of the session, if one is. */
  owed(sessionId: string, surfaceId: string): ThreadOpen | undefined;
  waitUntil(promise: Promise<unknown>): void;
  now(): number;
  /** The session's live text is wanted until `until`: the host is told, with the later of this and a browser's. Never wakes a machine. */
  watch(sessionId: string, until: number): void;
}

/** The guard on the feed's watch, and how much of it is left when a frame asks again. The watch ends at the session's stop, not by time. */
export const WATCH_MS = 24 * 3_600_000;
export const WATCH_RENEW_MS = WATCH_MS / 2;

/** The thread a session's runner writes to; `team` when the row knows it. */
export interface Own {
  team?: string;
  channel: string;
  ts: string;
}

/** The session's own thread among its surfaces: none for a session that has no thread of its own. */
export function slackThreads(surfaces: CalvinApiSurface[] | undefined, own: Own | undefined): Shown[] {
  if (!own) return [];
  return (surfaces ?? []).flatMap((s) => {
    const t = s.link?.slack;
    return t && t.channel === own.channel && t.ts === own.ts && (!own.team || t.team === own.team) ? [{ id: s.id, thread: t }] : [];
  });
}

/**
 * What the platform truthfully knows of the session. Where it works (`cwd`) and its branch are the machine's to say,
 * as a journal fact the fold reads (work 211, S4); the channel's name is the Slack side's to resolve. Until then
 * they are left out: paths are shown whole and the footer names neither.
 */
function facts(spec: CalvinSessionSpec): SessionFacts {
  return {
    key: spec.key,
    mode: spec.mode,
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.effort ? { effort: spec.effort } : {}),
    ...(spec.speed ? { speed: spec.speed } : {}),
  };
}

export class ThreadFeed {
  /** The writer each session's own thread has, and the surfaces that are that thread, as its last dispatch or its row said; null: none is fed. */
  private readonly shown = new Map<string, { writer: string; surfaces: Shown[] } | null>();
  /**
   * While a session's claim is out (`asking`), or failed and is owed: the `open` each of its surfaces is owed (the
   * last dispatch's, from the first one's place), the last place its log said it holds, and the live text heard
   * meanwhile. In memory alone.
   */
  private readonly claiming = new Map<string, Claim>();
  /** One stub per writer id. */
  private readonly writers = new Map<string, Writer>();
  /** Until when each session's live text was last asked of the host. */
  private readonly watched = new Map<string, number>();

  constructor(private readonly deps: ThreadFeedDeps) {}

  /**
   * A turn is about to go to the host: the session's thread is told, before the turn has output. `writer`: the id in
   * the session's row, or null until its claim has answered. `bot`: the place of a published bot's conversation, and
   * what the turn answers there.
   */
  open(sessionId: string, spec: CalvinSessionSpec, surfaces: CalvinApiSurface[] | undefined, at: { epoch: number; lastSeq: number }, writer: string | null, turnId?: string, bot?: { place: Shown; asked?: Asked }): void {
    const own = spec.kind === "thread" && spec.channel && spec.threadTs ? { channel: spec.channel, ts: spec.threadTs, ...(spec.teamId ? { team: spec.teamId } : {}) } : undefined;
    const shown = bot ? [bot.place] : slackThreads(surfaces, own);
    if (!shown.length) return void this.shown.set(sessionId, null);
    this.watch(sessionId, true);
    const about = { facts: facts(spec), title: spec.title, starter: (bot ? bot.asked?.person : spec.owner.slackUserId) ?? "" };
    const org = this.deps.organizationId();
    const machine = this.deps.machine();
    const dispatched = this.deps.dispatched(sessionId);
    const answers = bot && turnId ? { asked: [{ turn: turnId, dispatched, ...bot.asked }] } : {};
    const opens = shown.map((surface): ThreadOpen => this.from(sessionId, { org, machine, session: sessionId, surface, epoch: at.epoch, dispatched, head: at.lastSeq, ...(turnId ? { turnId } : {}), ...answers, about, seq: at.lastSeq }));
    if (writer) {
      // A claim that failed and was not asked again here: the row names the writer now, and what it kept is of no use.
      if (this.claiming.get(sessionId)?.asking === false) this.claiming.delete(sessionId);
      // Owed before it is sent, as the one that waits on a claim is: a Computer reset while the `open` is out has
      // nothing in memory, and an `open` that never arrived would be said again by nobody.
      for (const input of opens) this.deps.owe(sessionId, writer, input);
      return this.tell(sessionId, writer, shown, opens);
    }
    // Until the claim answers nothing is fed (design 029, S6). The `open` is owed from here, not from the claim's
    // failure: a Computer that is reset while its claim or its `open` is out has neither in memory, and the turn
    // would be shown by nobody, this one and the rest of it. The writer that has the `open` settles it (`tell`).
    this.shown.set(sessionId, null);
    const out = this.claiming.get(sessionId);
    if (out?.asking) {
      // A claim is out, asked at a dispatch before this one: one `open` follows it, this turn's from that turn's place.
      for (const input of opens) {
        const next = later(out.opens.get(input.surface.id), input);
        out.opens.set(input.surface.id, next);
        this.deps.owe(sessionId, null, next);
      }
      out.surfaces = shown;
      return;
    }
    for (const input of opens) this.deps.owe(sessionId, null, input);
    // One that failed and is owed keeps what it heard: this claim may answer before the owed one is asked again.
    const mine: Claim = { asking: true, opens: new Map(opens.map((input) => [input.surface.id, input])), surfaces: shown, live: out?.live ?? [], kept: out?.kept ?? 0, ...(out?.turn ? { turn: out.turn } : {}), ...(out?.held ? { held: out.held } : {}) };
    this.claiming.set(sessionId, mine);
    const asked = this.deps
      .bound(shown[0]!.thread, sessionId)
      .then(
        (id) => {
          // The outbox asked meanwhile and its writer has the `open` and what was kept (`again`): a second `open` here
          // would come after a later turn's, and put this turn's title and facts back.
          if (this.claiming.get(sessionId) !== mine) return;
          this.claiming.delete(sessionId);
          // The session holds no thread: no writer shows it, and nothing is owed.
          if (!id) {
            for (const surface of mine.opens.keys()) this.deps.settled(sessionId, surface);
            return;
          }
          this.deps.keep(sessionId, id);
          // Only what is still owed, as `again` says it: while the outbox's `open` was out the row named the writer, and
          // a later turn's `open` went to it. This turn's, said now, would be the last it hears.
          const said = [...mine.opens.values()].filter((input) => same(this.deps.owed(sessionId, input.surface.id), input));
          if (!said.length) return;
          this.tell(sessionId, id, mine.surfaces, said);
          this.caught(sessionId, id, mine);
          // What the session made while the claim was out: the writer reads it from the log now.
          const { held } = mine;
          if (held && said.some((input) => held.epoch !== input.epoch || held.seq > (input.seq ?? 0))) this.committed(sessionId, held.epoch, held.seq);
        },
        (error: unknown) => {
          // What it heard is kept until the owed one answers (`again`).
          mine.asking = false;
          warn(sessionId, "bound", error);
          // No object or Slack answered: asked again within the turn (the outbox), with the `open` owed at the dispatch.
        },
      )
      .catch((error: unknown) => warn(sessionId, "claimed", error));
    this.deps.waitUntil(asked);
  }

  /** After a writer has its `open`: the live text kept for it, in the order it was heard. Once: what is heard from here on is fed as it comes. */
  private caught(sessionId: string, id: string, claim: Claim): void {
    const { live } = claim;
    claim.live = [];
    for (const [epoch, deltas] of live) this.live(sessionId, id, epoch, deltas);
  }

  private tell(sessionId: string, id: string, surfaces: Shown[], opens: ThreadOpen[]): void {
    this.shown.set(sessionId, { writer: id, surfaces });
    for (const input of opens) {
      this.say(
        sessionId,
        id,
        "open",
        async (w) => {
          await w.open(input);
          // The one owed is this one: it arrived. A later turn's stays owed until its own arrives.
          if (same(this.deps.owed(sessionId, input.surface.id), input)) this.deps.settled(sessionId, input.surface.id);
        },
        // One that fails stays owed, as it is from the dispatch: the outbox says it again.
      );
    }
  }

  /** `input` from the first place the thread was not shown from: that of an `open` still owed for an earlier turn of its epoch. */
  private from(sessionId: string, input: ThreadOpen): ThreadOpen {
    return later(this.deps.owed(sessionId, input.surface.id), input);
  }

  /**
   * An owed `open`, said again (the Computer's outbox). `writer` null: the claim did not answer, and is asked first. It
   * throws when the claim does not answer or the writer does not have the `open`, and is then tried again.
   */
  async again(sessionId: string, writer: string | null, open: ThreadOpen): Promise<void> {
    let id = writer;
    if (!id) {
      id = await this.deps.bound(open.surface.thread, sessionId);
      // The session holds no thread: no writer shows it.
      if (!id) {
        if (this.claiming.get(sessionId)?.asking === false) this.claiming.delete(sessionId);
        return;
      }
      // While the claim was asked a later turn's claim answered and its `open` arrived, or took this one's place: this
      // one, said now, would be the last the writer hears, and put an earlier turn's title and facts back.
      if (!same(this.deps.owed(sessionId, open.surface.id), open)) return;
      this.deps.keep(sessionId, id);
    }
    await this.deps.writer(id).open(open);
    // What was heard while no writer was fed, after the `open` and before the session's frames are fed from the row.
    const out = this.claiming.get(sessionId);
    if (out && !this.shown.get(sessionId)) {
      this.claiming.delete(sessionId);
      this.caught(sessionId, id, out);
      const { held } = out;
      if (held && (held.epoch !== open.epoch || held.seq > (open.seq ?? 0))) this.say(sessionId, id, "committed", (w) => w.committed({ session: sessionId, epoch: held.epoch, seq: held.seq }));
    }
    // The row names the writer now, and the writer has its `open`: the session's next frame reads the row and is fed.
    // Not before the `open`: a writer takes nothing of a session it was not opened for.
    if (!this.shown.get(sessionId)) this.shown.delete(sessionId);
  }

  events(sessionId: string, epoch: number, events: CalvinJournalEvent[]): void {
    const told = this.threads(sessionId);
    if (told || this.claiming.has(sessionId)) this.watch(sessionId, false);
    if (!told) return;
    const fed = events.map(({ id, seq, type, turnId, actor, data }) => ({ id, seq, type, turnId, actor, data }));
    this.say(sessionId, told.writer, "events", (w) => w.events({ session: sessionId, epoch, events: fed }));
  }

  /** The log answered: it holds the session's events of `epoch` up to `seq`. */
  committed(sessionId: string, epoch: number, seq: number): void {
    const out = this.claiming.get(sessionId);
    if (out) out.held = { epoch, seq };
    const told = this.threads(sessionId);
    if (told) this.say(sessionId, told.writer, "committed", (w) => w.committed({ session: sessionId, epoch, seq }));
  }

  /** Live text, with `afterSeq`: the writer is its reader (design 029, 4.3.1). */
  deltas(sessionId: string, epoch: number, deltas: CalvinDelta[]): void {
    const told = this.threads(sessionId);
    const out = told ? undefined : this.claiming.get(sessionId);
    if (told || out) this.watch(sessionId, false);
    if (told) return this.live(sessionId, told.writer, epoch, deltas);
    if (!out) return;
    // The turn's alone: text of a turn that is over is in the log, and saying it would be saying what is stale.
    // Read from its text: a subagent's progress carries that subagent's turn, a tool being prepared may carry none.
    if (!deltas.length) return;
    const text = deltas.findLast((d) => typeof (d?.data as { blockId?: unknown; text?: unknown } | null)?.text === "string" && (d.data as { blockId?: unknown }).blockId !== undefined);
    const turn = text ? text.turnId : out.turn;
    if (turn !== out.turn) {
      out.turn = turn;
      out.live = [];
      out.kept = 0;
    }
    out.live.push([epoch, deltas]);
    out.kept += deltas.length;
    // The last `LIVE_MOST` deltas, as the writer keeps what is ahead of the log: the oldest go first, out of a batch
    // that holds more than the rest allows as well.
    while (out.kept > LIVE_MOST) {
      const first = out.live[0]!;
      const gone = Math.min(first[1].length, out.kept - LIVE_MOST);
      if (gone === first[1].length) out.live.shift();
      else first[1] = first[1].slice(gone);
      out.kept -= gone;
    }
  }

  /** The session's runner is stopped: its watch is over, and the next frame or `open` of it asks anew. */
  stopped(sessionId: string): void {
    this.watched.delete(sessionId);
  }

  /** The host is asked for the session's live text: at an `open` (`anew`), and from a frame when this object holds no watch (it woke in the middle of a turn, the session was stopped) or the guard is half gone. */
  private watch(sessionId: string, anew: boolean): void {
    const now = this.deps.now();
    if (!anew && (this.watched.get(sessionId) ?? 0) - now >= WATCH_RENEW_MS) return;
    this.watched.set(sessionId, now + WATCH_MS);
    this.deps.watch(sessionId, now + WATCH_MS);
  }

  private live(sessionId: string, id: string, epoch: number, deltas: CalvinDelta[]): void {
    // One that is not a delta is not passed on: Live's readers take it as it came, the fold does not.
    const fed = deltas.filter((d) => d && typeof d === "object" && typeof d.type === "string").map(({ type, turnId, data, offset, whole, afterSeq }) => ({ type, turnId, data, offset, ...(whole ? { whole } : {}), ...(afterSeq === undefined ? {} : { afterSeq }) }));
    if (!fed.length) return;
    this.say(sessionId, id, "deltas", (w) => w.deltas({ session: sessionId, epoch, deltas: fed }));
  }

  private threads(sessionId: string): { writer: string; surfaces: Shown[] } | null {
    let told = this.shown.get(sessionId);
    if (told === undefined) {
      const row = this.deps.row(sessionId);
      const surfaces = !row?.writer ? [] : row.place ? [row.place] : slackThreads(parse(row.surfaces), row.own);
      told = row?.writer && surfaces.length ? { writer: row.writer, surfaces } : null;
      this.shown.set(sessionId, told);
    }
    return told;
  }

  private say(sessionId: string, id: string, what: string, call: (writer: Writer) => Promise<void>): void {
    const said = new Promise<void>((resolve) => {
      let writer = this.writers.get(id);
      if (!writer) this.writers.set(id, (writer = this.deps.writer(id)));
      resolve(call(writer));
    }).catch((error: unknown) => {
      this.writers.delete(id);
      warn(sessionId, what, error);
    });
    this.deps.waitUntil(said);
  }
}

/** The most deltas kept while no writer is fed: what the writer itself holds of live text ahead of the log (feed.ts `HELD_MAX`). */
export const LIVE_MOST = 2_000;

interface Claim {
  /** The claim is out; false: it failed, and the outbox asks it again. */
  asking: boolean;
  opens: Map<string, ThreadOpen>;
  surfaces: Shown[];
  held?: { epoch: number; seq: number };
  /** The live text of `turn`, the last heard, and how many deltas that is. */
  live: [epoch: number, deltas: CalvinDelta[]][];
  kept: number;
  turn?: string | null;
}

/** The most turns one `open` tells of: what a writer that is not reached is owed of a bot's place. The oldest go first, and a file or a card of one is then lost and said (`thread.no_place`). */
export { ASKED_MOST };

/**
 * `next`, from where `first` began when that is an `open` of the same epoch and an earlier place, and with the turns
 * `first` told of, whatever its epoch. Its `head` stays its own.
 */
function later(first: ThreadOpen | undefined, next: ThreadOpen): ThreadOpen {
  if (!first) return next;
  const seq = first.epoch === next.epoch && (first.seq ?? 0) < (next.seq ?? 0) ? { seq: first.seq ?? 0 } : {};
  return { ...next, ...seq, ...(first.asked ? { asked: both(first.asked, next.asked ?? []) } : {}) };
}

/** The turns of two `open`s, each once and as its first dispatch said it, in the order of their dispatches. */
function both(first: AskedTurn[], next: AskedTurn[]): AskedTurn[] {
  const turns = new Map<string, AskedTurn>();
  for (const asked of [...first, ...next].sort((a, b) => a.dispatched - b.dispatched)) if (!turns.has(asked.turn)) turns.set(asked.turn, asked);
  return [...turns.values()].slice(-ASKED_MOST);
}

/** The `open` owed is `open` itself: that of the same dispatch, not one of another turn in its slot, and not gone. What a turn's `open` looks like is not who it is: two turns can say the same title, facts and place. */
function same(owed: ThreadOpen | undefined, open: ThreadOpen): boolean {
  return owed !== undefined && owed.dispatched === open.dispatched;
}

function warn(sessionId: string, what: string, error: unknown): void {
  console.warn(JSON.stringify({ level: "warn", event: "computer.thread_feed_failed", sessionId, what, message: String(error) }));
}

function parse(surfaces: string | null | undefined): CalvinApiSurface[] | undefined {
  if (!surfaces) return undefined;
  try {
    const parsed = JSON.parse(surfaces) as unknown;
    return Array.isArray(parsed) ? (parsed as CalvinApiSurface[]) : undefined;
  } catch {
    return undefined;
  }
}
