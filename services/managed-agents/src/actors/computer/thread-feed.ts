// What the Computer tells the thread writers of a session (design 029, S4): which session a Slack thread is about
// to show (`open`, at dispatch), the journal events on their way to the log (`events`, beside the append), that the
// log holds them (`committed`, at the append's answer) and the live text (`deltas`, beside Live's publish).
//
// Invariants:
// - Nothing here is waited for. Every call is handed to `waitUntil`; one that fails is said in a log line. The
//   writer makes up for each but one: a lost delta by the block's event, lost events by reading the log at the next
//   `committed`, a lost `committed` by the next one. A lost `open` it cannot make up for: a writer that was not told
//   of a session drops all it hears of it, so a session's first turn in a thread would show nothing. `open` alone is
//   tried again, and the writer reads from the log what it dropped meanwhile.
// - A session with no Slack surface costs one map read per frame.
// - Calls to one writer leave in the order they were said: one stub per thread is kept, and calls on a stub arrive
//   in order. A stub whose call failed is dropped, and the next call makes another.
// - Only the session's own thread is told: the one its runner writes to (`kind: "thread"`, its channel and ts). A
//   Slack surface that is another thread (a child announced in its parent's channel) shows nothing of the session
//   today, and its writer hears nothing.
// - `committed` is said only with what the log answered (its ack), never with what was sent to it.

import type { SessionFacts } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { CalvinDelta, CalvinJournalEvent } from "../../host-protocol/api-shapes.js";
import type { CalvinApiSurface } from "../../host-protocol/frames.js";
import type { CalvinSessionSpec } from "../../host-protocol/session.js";
import type { SlackThread, ThreadWriterRpc } from "../thread-writer/contract.js";

interface Shown {
  id: string;
  thread: SlackThread;
}

type Writer = Pick<ThreadWriterRpc, "open" | "events" | "deltas" | "committed">;

/** The waits before an `open` that failed is said again. */
export const OPEN_AGAIN_MS = [500, 2_000];

const nameOf = (t: SlackThread) => `${t.team}/${t.channel}/${t.ts}`;

export interface ThreadFeedDeps {
  organizationId(): string;
  writer(thread: SlackThread): Writer;
  /** The session's surfaces (`CalvinApiSurface[]` as JSON) and its own thread, as its row has them, for an object that woke in the middle of a turn. */
  row(sessionId: string): { surfaces: string | null; own: Own | undefined } | undefined;
  waitUntil(promise: Promise<unknown>): void;
  sleep?: (ms: number) => Promise<void>;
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
  /** The threads each session shows in, as its last dispatch or its row said. */
  private readonly shown = new Map<string, Shown[]>();
  /** Each thread's writer, as long as it answers: see the invariants. */
  private readonly writers = new Map<string, Writer>();
  /** Per thread, how many times it was opened: an `open` said again must still be its last. */
  private readonly opens = new Map<string, number>();

  constructor(private readonly deps: ThreadFeedDeps) {}

  /** A turn is about to go to the host: each of the session's threads is told, before the turn has output. */
  open(sessionId: string, spec: CalvinSessionSpec, surfaces: CalvinApiSurface[] | undefined, at: { epoch: number; lastSeq: number }): void {
    const own = spec.kind === "thread" && spec.channel && spec.threadTs ? { channel: spec.channel, ts: spec.threadTs, ...(spec.teamId ? { team: spec.teamId } : {}) } : undefined;
    const shown = slackThreads(surfaces, own);
    this.shown.set(sessionId, shown);
    const about = { facts: facts(spec), title: spec.title, starter: spec.owner.slackUserId ?? "" };
    const org = this.deps.organizationId();
    for (const surface of shown) {
      const name = nameOf(surface.thread);
      const n = (this.opens.get(name) ?? 0) + 1;
      this.opens.set(name, n);
      const open = (w: Writer) => w.open({ org, session: sessionId, surface, epoch: at.epoch, about, seq: at.lastSeq });
      // Said again only while no later `open` was said to the thread: an older one would bind it back.
      const again = async (tries: number): Promise<void> => {
        const wait = OPEN_AGAIN_MS[tries];
        if (wait === undefined) return;
        await (this.deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(wait);
        if (this.opens.get(name) === n) this.say(sessionId, surface.thread, "open", open, () => again(tries + 1));
      };
      this.say(sessionId, surface.thread, "open", open, () => again(0));
    }
  }

  events(sessionId: string, epoch: number, events: CalvinJournalEvent[]): void {
    const shown = this.threads(sessionId);
    if (!shown.length) return;
    const fed = events.map(({ id, seq, type, turnId, actor, data }) => ({ id, seq, type, turnId, actor, data }));
    for (const { thread } of shown) this.say(sessionId, thread, "events", (w) => w.events({ session: sessionId, epoch, events: fed }));
  }

  /** The log answered: it holds the session's events of `epoch` up to `seq`. */
  committed(sessionId: string, epoch: number, seq: number): void {
    for (const { thread } of this.threads(sessionId)) this.say(sessionId, thread, "committed", (w) => w.committed({ session: sessionId, epoch, seq }));
  }

  /** Live text, with `afterSeq`: the writer is its reader (design 029, 4.3.1). */
  deltas(sessionId: string, epoch: number, deltas: CalvinDelta[]): void {
    const shown = this.threads(sessionId);
    if (!shown.length) return;
    // One that is not a delta is not passed on: Live's readers take it as it came, the fold does not.
    const fed = deltas.filter((d) => d && typeof d === "object" && typeof d.type === "string").map(({ type, turnId, data, offset, whole, afterSeq }) => ({ type, turnId, data, offset, ...(whole ? { whole } : {}), ...(afterSeq === undefined ? {} : { afterSeq }) }));
    if (!fed.length) return;
    for (const { thread } of shown) this.say(sessionId, thread, "deltas", (w) => w.deltas({ session: sessionId, epoch, deltas: fed }));
  }

  private threads(sessionId: string): Shown[] {
    let shown = this.shown.get(sessionId);
    if (!shown) {
      const row = this.deps.row(sessionId);
      shown = slackThreads(parse(row?.surfaces), row?.own);
      this.shown.set(sessionId, shown);
    }
    return shown;
  }

  private say(sessionId: string, thread: SlackThread, what: string, call: (writer: Writer) => Promise<void>, failed?: () => Promise<void>): void {
    const name = nameOf(thread);
    const said = new Promise<void>((resolve) => {
      let writer = this.writers.get(name);
      if (!writer) this.writers.set(name, (writer = this.deps.writer(thread)));
      resolve(call(writer));
    }).catch((error: unknown) => {
      // A stub that failed may fail every call after it: the next is said to a new one.
      this.writers.delete(name);
      console.warn(JSON.stringify({ level: "warn", event: "computer.thread_feed_failed", sessionId, what, message: String(error) }));
      return failed?.();
    });
    this.deps.waitUntil(said);
  }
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
