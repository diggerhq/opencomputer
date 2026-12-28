// The feed of the session a thread shows, between the object's row and its `Feed` (feed.ts): which session is fed,
// where its fold is kept, where its log is read, and where its calls go.
//
// Shadow is not a mode of the fold or of the sender. The same fold makes the same calls through the same `sender`;
// what differs is the dispatch under it. Under a generation that holds the thread it is the thread's `Dispatch`. Under
// any other it is `shadow`, which sends nothing, answers as Slack would have, and says each call it was asked for
// (`shadow.call`): the method, when, the generation, and what text the call covers. No text leaves the object.

import type { Block } from "../../../../../computer/contracts/slack/message-writer.js";
import type { Call as FoldCall, Lost } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { Call, Outcome } from "../../durable/dispatch.js";
import type { Sql } from "../../durable/sql.js";
import type { Emitter } from "../../telemetry/log-emitter.js";
import type { ThreadFed, ThreadState } from "./contract.js";
import { begun, Feed, type At, type FedDelta, type FedEvent, type FeedOptions, type Kept, type Shortened } from "./feed.js";
import { fresh, sender, type Sends } from "./show.js";
import type { SlackPlace } from "./slack-thread.js";
import { about, advance, read } from "./store.js";

export interface FedOptions {
  sql: Sql;
  emit: Emitter;
  /** The session's log after a place in it (SessionLog's events read). */
  log(session: string, after: At): ReturnType<FeedOptions["log"]>;
  /** The thread in Slack, for the generation that holds it. */
  place(state: ThreadState): { dispatch: Sends; slack: Pick<SlackPlace, "upload"> };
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
  private now: { session: string; feed: Feed } | undefined;
  /** Where the text of the last shadow call that carried some ended. */
  private covered: { item: string; offset: number } | undefined;
  private made = 0;

  constructor(private readonly o: FedOptions) {}

  /**
   * The thread was bound to `session` (the object's `open`). `began`: by this call, so nothing can have been missed;
   * otherwise the Feed, if this object has none, is one that woke.
   */
  opened(session: string, began: boolean): void {
    if (this.now?.session === session) return;
    this.feed(session, !began);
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

  /** The Feed of `session`, if the thread shows it: made from the row when this object has none. */
  private feed(session: string, woke = true): Feed | undefined {
    if (this.now?.session === session) return this.now.feed;
    const row = read(this.o.sql);
    if (!row || row.session !== session) return undefined;
    // The thread shows another session by now: the one before sends nothing more.
    this.now?.feed.end();
    this.covered = undefined;
    const kept = (row.fold as Kept | null) ?? begun(this.fresh(), { epoch: row.epoch, seq: row.cursor });
    let made: Feed | undefined;
    const send = this.sender(session, () => made?.at);
    made = new Feed(kept, {
      send,
      log: (after) => this.o.log(session, after),
      keep: (k) => advance(this.o.sql, session, { epoch: k.epoch, cursor: k.cursor }, k),
      fresh: (at) => this.fresh(at),
      ...(this.o.card ? { card: this.o.card } : {}),
      woke,
      restarted: (why, shortened) => this.restarted(why, shortened),
      ...(this.o.now ? { now: this.o.now } : {}),
    });
    this.now = { session, feed: made };
    return made;
  }

  private fresh(at?: At) {
    const a = about(this.o.sql);
    if (!a) throw new Error("the thread shows no session");
    return fresh({ session: a.facts, ...(at ? { from: `${at.epoch}.${at.seq}` } : {}) });
  }

  private restarted(why: string, shortened: Shortened[]): void {
    this.o.emit("thread.restarted", { why, shortened: shortened.length });
    // Text a person saw is taken back: the one case (design 029, "Unconfirmed text"). Said, so that how often is known.
    for (const s of shortened) this.o.emit("thread.shortened", { why, from_chars: s.from, to_chars: s.to });
  }

  /**
   * The fold's calls, sent under whatever generation the row names when each is made: the thread's dispatch when the
   * platform holds it, `shadow` when it does not. A handoff between two calls moves the next one over.
   */
  private sender(session: string, at: () => { item: string; offset: number } | undefined): (call: FoldCall) => Promise<Outcome> {
    let under: { generation: number; holder: string; send: (call: FoldCall) => Promise<Outcome> } | undefined;
    return (call) => {
      const state = read(this.o.sql);
      if (!state || state.session !== session) return Promise.resolve({ type: "stale" });
      if (under?.generation !== state.generation || under.holder !== state.holder) {
        const held = state.holder === "platform";
        const place = held ? this.o.place(state) : undefined;
        under = {
          generation: state.generation,
          holder: state.holder,
          send: sender({
            dispatch: place?.dispatch ?? this.shadow(state.generation, at),
            // Shadow's `apart` does not run the work, so nothing is uploaded.
            slack: place?.slack ?? { upload: () => async () => ({ did: "done" }) },
            thread: state.thread,
            session: () => {
              const a = about(this.o.sql);
              return { id: session, title: a?.title ?? "", starter: a?.starter ?? "" };
            },
            generation: state.generation,
            stored: (attachment) => this.o.stored(state, attachment),
            // What shadow did not send did not fail: the log is told nothing.
            lost: (key, lost) => (held ? this.o.lost(state, key, lost) : Promise.resolve({ type: "done" })),
          }),
        };
      }
      return under.send(call);
    };
  }

  /** A dispatch that sends nothing and says what it was asked for. Ids are its own: nothing of Slack's is named by them. */
  private shadow(generation: number, at: () => { item: string; offset: number } | undefined): Sends {
    const say = (call: Call): void => {
      const n = chars(call);
      const last = n > 0 ? at() : undefined;
      const first = n > 0 ? (this.covered ?? (last ? { item: last.item, offset: Math.max(0, last.offset - n) } : undefined)) : undefined;
      if (last) this.covered = last;
      this.o.emit("shadow.call", {
        method: call.method,
        requested_at: (this.o.now ?? Date.now)(),
        generation,
        ...(n > 0 ? { text_chars: n } : {}),
        ...(first && last ? { first_item: first.item, first_offset: first.offset, last_item: last.item, last_offset: last.offset } : {}),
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
