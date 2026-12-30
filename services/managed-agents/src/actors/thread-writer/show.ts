// What drives the fold (computer/contracts/slack/thread-fold.ts) for one session in one thread: inputs go in, the
// calls it asks for are sent, and how they ended goes back in. The feed gives it the log's events and deltas.
//
// What is sent before the fold is kept is not lost with the object. `saved` is what to keep: the fold and the calls
// that are out. A Show made from it takes up where that one stood, and is then given the log from the kept cursor.

import { again, fold as begin, step, type Call, type Fold, type FoldInput, type Lost } from "../../../../../computer/contracts/slack/thread-fold.js";
import { barCall } from "../../../../../computer/contracts/slack/context-bar.js";
import { fileCalls } from "../../../../../computer/contracts/slack/file-calls.js";
import { messageCall, noteCall, statusCall, type SlackCall } from "../../../../../computer/contracts/slack/slack-call.js";
import type { Dispatch, Outcome } from "../../durable/dispatch.js";
import { told, track, whose, type Turns, type Where, type Whose } from "./asked.js";
import type { SlackThread } from "./contract.js";
import { named, type SlackPlace } from "./slack-thread.js";

type Without<T> = T extends unknown ? Omit<T, "at"> : never;
export type ShowInput = Without<FoldInput>;

/** How many due wakes one input may be followed by at once; past it the timer takes the next, so a fold that
 * is always due cannot hold the object. */
const DUE_STEPS = 8;

/** Plain data. */
export interface Saved {
  fold: Fold;
  calls: Call[];
  /** A bot's fold only (asked.ts). */
  turns?: Turns;
}

export const fresh = (o: Parameters<typeof begin>[0]): Saved => ({ fold: begin(o), calls: [] });

export interface ShowOptions {
  /** Send a call, in order, and say how it ended. `whose`: a bot's fold says which turn the call is of. */
  send(call: Call, whose?: Whose): Promise<Outcome>;
  /** Nothing is shown as running and no call is out. */
  idle?(): void;
  /** An input was folded and its calls sent: the end of each `give`. */
  gave?(): void;
  /** The state was kept before text that may have gone out since: open messages are left as they are until the fold has what they show (the fold's `woken`, `hold`). */
  hold?: boolean;
  now?: () => number;
}

export class Show {
  private readonly fold: Fold;
  private readonly turns: Turns | undefined;
  /** The calls that are out, by number. */
  private readonly out = new Map<number, Call>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wasIdle = true;
  private readonly now: () => number;

  constructor(
    saved: Saved,
    private readonly o: ShowOptions,
  ) {
    this.fold = saved.fold;
    this.turns = saved.turns;
    this.now = o.now ?? Date.now;
    // A fold that has made no call still may have a message in Slack: the object before it sent after it last kept.
    if (this.fold.n === 0) {
      if (o.hold) this.give({ type: "woken", hold: true });
      return;
    }
    this.wasIdle = false;
    // Not every call that was out is sent again; the fold says which (`again`), and writes the messages of the others whole.
    for (const call of saved.calls) if (again(this.fold, call, o.hold === true)) this.send(call);
    this.give({ type: "woken", ...(o.hold ? { hold: true as const } : {}) });
  }

  give(input: ShowInput): void {
    // A wake that is due already is taken here and not by a timer: a timer of 0 ms waits behind whatever the object
    // does next (a store, another object's call), and a reply's start is asked for by such a wake.
    let wake: number | undefined;
    let next: ShowInput | undefined = input;
    for (let steps = 0; next; steps++) {
      const at = this.now();
      const stepped = step(this.fold, { ...next, at } as FoldInput);
      if (this.turns) {
        const at = next.type === "message" || next.type === "record" ? next.turn : undefined;
        track(this.turns, this.fold, [...this.out.values(), ...stepped.calls], at, next.type === "message");
      }
      for (const call of stepped.calls) this.send(call);
      wake = stepped.wake;
      next = wake !== undefined && wake <= at && steps < DUE_STEPS ? { type: "wake" } : undefined;
    }
    clearTimeout(this.timer);
    this.timer = wake === undefined ? undefined : setTimeout(() => this.give({ type: "wake" }), Math.max(0, wake - this.now()));
    const idle = !this.fold.busy && this.fold.closer.length === 0 && this.out.size === 0;
    if (idle && !this.wasIdle) this.o.idle?.();
    this.wasIdle = idle;
    this.o.gave?.();
  }

  /** Keep both in one commit with the cursor of the last event given. */
  saved(): Saved {
    return { fold: this.fold, calls: [...this.out.values()], ...(this.turns ? { turns: this.turns } : {}) };
  }

  /** Another takes the thread over: no timer fires after this. */
  end(): void {
    clearTimeout(this.timer);
  }

  private send(call: Call): void {
    this.out.set(call.n, call);
    void this.o.send(call, this.turns && whose(this.turns, this.fold, call)).then((outcome) => {
      if (outcome.type === "stale") return this.end();
      this.out.delete(call.n);
      if (this.turns && call.to === "session" && call.status === "processing" && outcome.type === "done") told(this.turns);
      const { n } = call;
      if (outcome.type === "done") this.give({ type: "done", call: n, ...(outcome.id === undefined ? {} : call.to === "file" ? { file: outcome.id } : { ts: outcome.id }), ...(outcome.earlier ? { earlier: true } : {}) });
      else if (outcome.type === "failed") this.give({ type: "failed", call: n, code: outcome.code });
      else this.give({ type: "unknown", call: n });
    });
  }
}

export interface Session {
  id: string;
  /** Its name, which Slack's list of agent sessions shows. */
  title: string;
  /** The Slack user it answers when a call names nobody. */
  starter: string;
}

/** What the sender asks of a dispatch: the thread's (durable/dispatch.ts), or one that sends nothing (fed.ts, shadow). */
export type Sends = Pick<Dispatch, "create" | "repeat" | "once" | "aside" | "apart">;

export interface SenderOptions {
  dispatch: Sends;
  slack: Pick<SlackPlace, "upload">;
  thread: SlackThread;
  session(): Session;
  /** The generation that holds the thread, which every call goes under. */
  generation: number;
  /** The bytes of one of the session's attachments, or null while they are not stored. */
  stored(attachment: string): Promise<ReadableStream | null>;
  /** Tell the session's log, once under `key`, that a call failed for good and what it carried is not shown. */
  lost(key: string, lost: Lost): Promise<Outcome>;
}

/**
 * What Slack says of a stream asked for where there is no thread to answer in (docs.slack.dev, chat.startStream). At the
 * top level of a direct message it always would, so it is not asked: the message is posted and edited instead, at once
 * and then at the message writer's pace for edits.
 */
const NO_THREAD = "invalid_thread_ts";

/** The largest file Slack takes: the runner's limit (send-file-deliver.ts). */
const SLACK_FILE_MAX = 1_000_000_000;
const TOO_LARGE = "too_large";
/** In place of Slack's id of a bot's file that did not get there, with why. Slack's begin with F. */
const UNSENT = "unsent:";

/** What a bot's thread shows for a file that could not be sent. Its name is the agent's, so nothing in it can name a person or a channel. */
const unsent = (name: string, code: string): string => {
  const plain = name.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return code === TOO_LARGE ? `“${plain}” is too large for Slack.` : `“${plain}” could not be sent to Slack.`;
};

/** Send the fold's calls to the thread. `where`: a bot's place says it for each call (asked.ts); without it every one goes in the thread. */
export function sender({ dispatch, slack, thread, session, generation, stored, lost }: SenderOptions): (call: Call, where?: Where) => Promise<Outcome> {
  /** Count what was said of the session's status and shown in its bar: only the latest is worth repeating. */
  let said = 0;
  let bars = 0;
  return (call, where) => {
    const { id, title, starter } = session();
    /** The fold names things within its session; the thread may show another later. */
    const keyed = (name: string) => `${id}/${name}`;
    if (call.to === "log") return lost(keyed(call.key), call.lost);
    const at: Where = where ?? { threadTs: thread.ts ?? undefined };
    const place = { channel: thread.channel, ...(at.threadTs === undefined ? {} : { threadTs: at.threadTs }) };
    if (call.to === "file") {
      const { file } = call;
      const upload = () => dispatch.apart(slack.upload(file, () => stored(file.attachment.id)), generation);
      // By the attachment and not Slack's id: a session taken up again may have uploaded it anew.
      const key = keyed(`file.${file.attachment.id}`);
      const share = (id: string) => dispatch.create(key, fileCalls(file, place, id)[1], generation);
      if (thread.bot === undefined) return call.op === "upload" ? upload() : share(call.slack);
      if (call.op === "upload") {
        // Said to be uploaded all the same, so that the fold asks for it where it belongs, and the line goes there.
        const failed = (code: string): Outcome => ({ type: "done", id: UNSENT + code });
        if (file.attachment.bytes > SLACK_FILE_MAX) return Promise.resolve(failed(TOO_LARGE));
        return upload().then((outcome) => (outcome.type === "failed" ? failed(outcome.code) : outcome));
      }
      const instead = async (code: string): Promise<Outcome> => {
        const line = `${key}.unsent`;
        const said = await dispatch.create(line, named(noteCall(place, unsent(file.attachment.name, code)), line), generation);
        // Of a line that failed too the fold tells the log itself.
        if (said.type === "done") await lost(key, { what: "file", code, ref: file.attachment.id });
        return said;
      };
      if (call.slack.startsWith(UNSENT)) return instead(call.slack.slice(UNSENT.length));
      return share(call.slack).then((outcome) => (outcome.type === "failed" ? instead(outcome.code) : outcome));
    }
    if (call.to === "channel") {
      const mine = ++bars;
      return dispatch.aside(barCall(thread.channel, call.bar), generation, () => bars === mine);
    }
    if (call.to === "thread") return dispatch.create(keyed(call.key), named(noteCall(place, call.text), keyed(call.key)), generation);
    const person = at.person ?? call.person ?? starter;
    if (call.status) said += 1;
    if (call.to === "session") {
      if (at.left) void dispatch.aside(statusCall({ channel: thread.channel, threadTs: at.left, title, userId: person }, "active"), generation, () => true);
      // Slack shows a session's status in a thread (docs.slack.dev, agents.sessions.setStatus), and here is none.
      if (at.threadTs === undefined) return Promise.resolve({ type: "done" });
      const mine = said;
      return dispatch.aside(statusCall({ ...place, title, userId: person }, call.status), generation, () => said === mine);
    }
    const { intent } = call;
    if (intent.op === "start" && at.threadTs === undefined) return Promise.resolve({ type: "failed", code: NO_THREAD });
    const made: SlackCall = messageCall({ ...place, recipientUserId: person, recipientTeamId: thread.team }, intent, call.status);
    switch (intent.op) {
      case "start":
      case "post": {
        const key = keyed(call.key ?? call.message);
        return dispatch.create(key, named(made, key), generation);
      }
      case "append":
        return dispatch.once(made, generation);
      case "stop":
        return intent.chunks.length || intent.blocks ? dispatch.once(made, generation) : dispatch.repeat(made, generation);
      case "update":
      case "delete":
        return dispatch.repeat(made, generation);
    }
  };
}
