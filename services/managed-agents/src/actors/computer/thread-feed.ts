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
// - Calls to one writer leave in the order they were said: one stub per id is kept, and calls on a stub arrive
//   in order. A stub whose call failed is dropped, and the next call makes another.
// - Only the session's own thread is told: the one its runner writes to (`kind: "thread"`, its channel and ts). A
//   Slack surface that is another thread (a child announced in its parent's channel) shows nothing of the session
//   today, and its writer hears nothing.
// - `committed` is said only with what the log answered (its ack), never with what was sent to it.

import type { SessionFacts } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { CalvinDelta, CalvinJournalEvent } from "../../host-protocol/api-shapes.js";
import type { CalvinApiSurface } from "../../host-protocol/frames.js";
import type { CalvinSessionSpec } from "../../host-protocol/session.js";
import type { SlackThread, ThreadOpen, ThreadWriterRpc } from "../thread-writer/contract.js";

interface Shown {
  id: string;
  thread: SlackThread;
}

type Writer = Pick<ThreadWriterRpc, "open" | "events" | "deltas" | "committed">;

export interface ThreadFeedDeps {
  organizationId(): string;
  /** The name of the machine this Computer is: where the writer reports what the thread could not show. */
  machine(): string;
  /** A writer by its id. */
  writer(id: string): Writer;
  /** The session's surfaces (`CalvinApiSurface[]` as JSON), its own thread and its writer's id, as its row has them, for an object that woke in the middle of a turn. */
  row(sessionId: string): { surfaces: string | null; own: Own | undefined; writer: string | null } | undefined;
  /** For a session whose row has no writer: the claim of its thread's (first claim wins, everyone gets the stored id), or null when the session does not hold the thread. */
  bound(thread: SlackThread, sessionId: string): Promise<string | null>;
  /** The answered id, into the session's row. */
  keep(sessionId: string, writer: string): void;
  /** An `open` that failed: said again until the writer has it. */
  owe(sessionId: string, writer: string, open: ThreadOpen): void;
  waitUntil(promise: Promise<unknown>): void;
}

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
  /** While a session's claim is out: the last place its log said it holds (null: none yet). In memory alone. */
  private readonly claiming = new Map<string, { epoch: number; seq: number } | null>();
  /** One stub per writer id. */
  private readonly writers = new Map<string, Writer>();

  constructor(private readonly deps: ThreadFeedDeps) {}

  /**
   * A turn is about to go to the host: the session's thread is told, before the turn has output. `writer`: the id in
   * the session's row, or null until its claim has answered.
   */
  open(sessionId: string, spec: CalvinSessionSpec, surfaces: CalvinApiSurface[] | undefined, at: { epoch: number; lastSeq: number }, writer: string | null): void {
    const own = spec.kind === "thread" && spec.channel && spec.threadTs ? { channel: spec.channel, ts: spec.threadTs, ...(spec.teamId ? { team: spec.teamId } : {}) } : undefined;
    const shown = slackThreads(surfaces, own);
    if (!shown.length) return void this.shown.set(sessionId, null);
    const about = { facts: facts(spec), title: spec.title, starter: spec.owner.slackUserId ?? "" };
    const org = this.deps.organizationId();
    const machine = this.deps.machine();
    const tell = (id: string) => {
      this.shown.set(sessionId, { writer: id, surfaces: shown });
      for (const surface of shown) {
        const input: ThreadOpen = { org, machine, session: sessionId, surface, epoch: at.epoch, about, seq: at.lastSeq };
        this.say(sessionId, id, "open", (w) => w.open(input), () => this.deps.owe(sessionId, id, input));
      }
    };
    if (writer) return tell(writer);
    // Until the claim answers nothing is fed (design 029, S6). A claim that fails or answers null is asked again at
    // the next dispatch.
    this.shown.set(sessionId, null);
    if (!this.claiming.has(sessionId)) this.claiming.set(sessionId, null);
    const asked = this.deps
      .bound(shown[0]!.thread, sessionId)
      .then((id) => {
        if (!id) return;
        this.deps.keep(sessionId, id);
        tell(id);
        // What the turn made while the claim was out: the writer reads it from the log now.
        const held = this.claiming.get(sessionId);
        if (held && (held.epoch !== at.epoch || held.seq > at.lastSeq)) this.committed(sessionId, held.epoch, held.seq);
      })
      .catch((error: unknown) => warn(sessionId, "bound", error))
      .finally(() => this.claiming.delete(sessionId));
    this.deps.waitUntil(asked);
  }

  /** An owed `open`, said again (the Computer's outbox). It throws when the writer does not have it. */
  async again(writer: string, open: ThreadOpen): Promise<void> {
    await this.deps.writer(writer).open(open);
  }

  events(sessionId: string, epoch: number, events: CalvinJournalEvent[]): void {
    const told = this.threads(sessionId);
    if (!told) return;
    const fed = events.map(({ id, seq, type, turnId, actor, data }) => ({ id, seq, type, turnId, actor, data }));
    this.say(sessionId, told.writer, "events", (w) => w.events({ session: sessionId, epoch, events: fed }));
  }

  /** The log answered: it holds the session's events of `epoch` up to `seq`. */
  committed(sessionId: string, epoch: number, seq: number): void {
    if (this.claiming.has(sessionId)) this.claiming.set(sessionId, { epoch, seq });
    const told = this.threads(sessionId);
    if (told) this.say(sessionId, told.writer, "committed", (w) => w.committed({ session: sessionId, epoch, seq }));
  }

  /** Live text, with `afterSeq`: the writer is its reader (design 029, 4.3.1). */
  deltas(sessionId: string, epoch: number, deltas: CalvinDelta[]): void {
    const told = this.threads(sessionId);
    if (!told) return;
    // One that is not a delta is not passed on: Live's readers take it as it came, the fold does not.
    const fed = deltas.filter((d) => d && typeof d === "object" && typeof d.type === "string").map(({ type, turnId, data, offset, whole, afterSeq }) => ({ type, turnId, data, offset, ...(whole ? { whole } : {}), ...(afterSeq === undefined ? {} : { afterSeq }) }));
    if (!fed.length) return;
    this.say(sessionId, told.writer, "deltas", (w) => w.deltas({ session: sessionId, epoch, deltas: fed }));
  }

  private threads(sessionId: string): { writer: string; surfaces: Shown[] } | null {
    let told = this.shown.get(sessionId);
    if (told === undefined) {
      const row = this.deps.row(sessionId);
      const surfaces = row?.writer ? slackThreads(parse(row.surfaces), row.own) : [];
      told = row?.writer && surfaces.length ? { writer: row.writer, surfaces } : null;
      this.shown.set(sessionId, told);
    }
    return told;
  }

  private say(sessionId: string, id: string, what: string, call: (writer: Writer) => Promise<void>, failed?: () => void): void {
    const said = new Promise<void>((resolve) => {
      let writer = this.writers.get(id);
      if (!writer) this.writers.set(id, (writer = this.deps.writer(id)));
      resolve(call(writer));
    }).catch((error: unknown) => {
      this.writers.delete(id);
      warn(sessionId, what, error);
      failed?.();
    });
    this.deps.waitUntil(said);
  }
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
