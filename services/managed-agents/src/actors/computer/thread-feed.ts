// What the Computer tells the thread writers of a session (design 029, S4): which session a Slack thread is about
// to show (`open`, at dispatch), the journal events on their way to the log (`events`, beside the append), that the
// log holds them (`committed`, at the append's answer) and the live text (`deltas`, beside Live's publish).
//
// Invariants:
// - Nothing here is waited for. Every call is handed to `waitUntil`; one that fails is said in a log line and not
//   tried again. The writer makes up for each: a lost delta by the block's event, lost events by reading the log at
//   the next `committed`, a lost `committed` by the next one, a lost `open` by the next turn's.
// - A session with no Slack surface costs one map read per frame.
// - Calls to one writer leave in the order they were said: one stub per thread is kept, and calls on a stub arrive
//   in order. A stub whose call failed is dropped, and the next call makes another.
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

export interface ThreadFeedDeps {
  organizationId(): string;
  writer(thread: SlackThread): Writer;
  /** The session's surfaces as its row has them (`CalvinApiSurface[]` as JSON), for an object that woke in the middle of a turn. */
  surfaces(sessionId: string): string | null | undefined;
  waitUntil(promise: Promise<unknown>): void;
}

/** The Slack threads among a session's surfaces. */
export function slackThreads(surfaces: CalvinApiSurface[] | undefined): Shown[] {
  return (surfaces ?? []).flatMap((s) => (s.link?.slack ? [{ id: s.id, thread: s.link.slack }] : []));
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
  /** One stub per thread, by team, channel and ts. */
  private readonly writers = new Map<string, Writer>();

  constructor(private readonly deps: ThreadFeedDeps) {}

  /** A turn is about to go to the host: each of the session's threads is told, before the turn has output. */
  open(sessionId: string, spec: CalvinSessionSpec, surfaces: CalvinApiSurface[] | undefined, at: { epoch: number; lastSeq: number }): void {
    const shown = slackThreads(surfaces);
    this.shown.set(sessionId, shown);
    const about = { facts: facts(spec), title: spec.title, starter: spec.owner.slackUserId ?? "" };
    const org = this.deps.organizationId();
    for (const surface of shown) this.say(sessionId, surface.thread, "open", (w) => w.open({ org, session: sessionId, surface, epoch: at.epoch, about, seq: at.lastSeq }));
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
      shown = slackThreads(parse(this.deps.surfaces(sessionId)));
      this.shown.set(sessionId, shown);
    }
    return shown;
  }

  private say(sessionId: string, thread: SlackThread, what: string, call: (writer: Writer) => Promise<void>): void {
    const name = `${thread.team}:${thread.channel}:${thread.ts}`;
    const said = new Promise<void>((resolve) => {
      let writer = this.writers.get(name);
      if (!writer) this.writers.set(name, (writer = this.deps.writer(thread)));
      resolve(call(writer));
    }).catch((error: unknown) => {
      this.writers.delete(name);
      console.warn(JSON.stringify({ level: "warn", event: "computer.thread_feed_failed", sessionId, what, message: String(error) }));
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
