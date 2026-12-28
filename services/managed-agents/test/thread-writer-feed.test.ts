import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { read, reader, type Reported } from "../../../computer/contracts/slack/journal-records.js";
import type { Call } from "../../../computer/contracts/slack/thread-fold.js";
import { begun, Feed, READ_AGAIN_MS, UNHELD_AFTER_MS, type FedDelta, type FedEvent, type At, type FeedOptions, type Kept, type Shortened } from "../src/actors/thread-writer/feed.js";
import { fresh, Show, type ShowInput } from "../src/actors/thread-writer/show.js";
import type { Outcome } from "../src/durable/dispatch.js";

/**
 * The feed (design 029, S4): journal batches before the log acknowledged them, the acknowledgements, and live text,
 * into the fold and out to a Slack that keeps what lands.
 *
 * Two things are shown. Fed the recorded fixtures, the thread ends as it does when the fold is given the same
 * records directly. And whatever happens to an append (refused, late, said again by a Computer that restarted,
 * overtaken by another generation of the session), the thread ends holding what the log holds.
 */

const START = Date.parse("2026-12-28T12:00:00Z");
const ANSWER_MS = 40;
const card = () => ({ text: "card", blocks: [] });

interface Message {
  key: string;
  text: string;
  cards: Record<string, string>;
  blocks: unknown;
  open: boolean;
}

/** Slack, as far as the fold's calls reach it. A message made under a key that exists is that message (the dispatch's `create`). */
class Slack {
  messages: Message[] = [];
  status: string | undefined;
  bar: unknown;
  calls: Call[] = [];
  private ids = new Map<string, Message>();
  private n = 0;
  private files = 0;

  /** Calls that do not reach Slack: the object that made them is gone before they leave it. */
  lose: ((call: Call) => boolean) | undefined;
  /** Calls that reach Slack and whose answer reaches nobody: the object is gone inside the round trip. */
  deaf: ((call: Call) => boolean) | undefined;

  send = (call: Call): Promise<Outcome> => {
    if (this.lose?.(call)) return new Promise(() => {});
    this.calls.push(call);
    const outcome = this.land(call);
    if (this.deaf?.(call)) return new Promise(() => {});
    return new Promise((resolve) => setTimeout(() => resolve(outcome), ANSWER_MS));
  };

  private make(key: string, m: Partial<Message>): Outcome {
    const earlier = this.messages.find((x) => x.key === key);
    if (earlier) return { type: "done", id: [...this.ids].find(([, x]) => x === earlier)![0], earlier: true };
    const made: Message = { key, text: "", cards: {}, blocks: null, open: false, ...m };
    const id = `1.${++this.n}`;
    this.ids.set(id, made);
    this.messages.push(made);
    return { type: "done", id };
  }

  private land(call: Call): Outcome {
    if (call.to === "log") return { type: "done" };
    if (call.to === "session") return (this.status = call.status), { type: "done" };
    if (call.to === "channel") return (this.bar = call.bar), { type: "done" };
    if (call.to === "thread") return this.make(call.key, { text: call.text });
    if (call.to === "file") return call.op === "upload" ? { type: "done", id: `F${++this.files}` } : this.make(`file.${call.file.attachment.id}`, { text: call.file.attachment.name });
    if (call.status) this.status = call.status;
    const i = call.intent;
    const add = (m: Message, chunks: { type: string; text?: string; id?: string }[]) => {
      for (const c of chunks) {
        if (c.type === "markdown_text") m.text += c.text ?? "";
        else m.cards[c.id ?? ""] = JSON.stringify(c);
      }
    };
    if (i.op === "start" || i.op === "post") {
      const out = this.make(call.key ?? call.message, i.op === "start" ? { open: true } : { blocks: i.blocks, text: i.text ?? "" });
      if (out.type === "done" && !out.earlier && i.op === "start") add(this.ids.get(out.id!)!, i.chunks as never);
      return out;
    }
    const at = this.ids.get(i.ts);
    if (!at || !this.messages.includes(at)) return { type: "failed", code: "message_not_found" };
    switch (i.op) {
      case "append":
      case "stop":
        // A stop of a stream that already ended says so, and the driver takes that as done.
        if (!at.open) return i.op === "stop" && !i.chunks.length && !i.blocks ? { type: "done" } : { type: "failed", code: "message_not_in_streaming_state" };
        add(at, i.chunks as never);
        if (i.op === "stop") {
          at.open = false;
          if (i.blocks) at.blocks = i.blocks;
        }
        return { type: "done" };
      case "update":
        if (at.open) return { type: "failed", code: "streaming_state_conflict" };
        Object.assign(at, { text: i.text ?? "", cards: {}, blocks: i.blocks });
        return { type: "done" };
      case "delete":
        this.messages = this.messages.filter((m) => m !== at);
        return { type: "done" };
    }
  }

  /** Everything the thread holds, without Slack's ids. */
  get state() {
    return JSON.parse(JSON.stringify({ messages: this.messages.map(({ key: _, ...m }) => m), status: this.status, bar: this.bar }));
  }

  /** What a person reads, message by message: the numbered words and tools, wherever in the message they are. */
  get shown(): string[] {
    const all = this.messages.map((m) => [...new Set(`${m.text} ${Object.values(m.cards).join(" ")} ${JSON.stringify(m.blocks).replaceAll("\\n", " ")}`.match(/\b[wt]\d+\b/g) ?? [])].sort((a, b) => b[0]!.localeCompare(a[0]!) || Number(a.slice(1)) - Number(b.slice(1))).join(" ") + (m.open ? " (streaming)" : ""));
    return all.filter((m) => m);
  }
}

const session = { cwd: "/w", key: "C1-1.0", mode: "default" } as const;

/** The log, the object's storage and its feed. `wake` is the object evicted and begun again from what it kept. */
class World {
  slack = new Slack();
  log: FedEvent[] = [];
  epoch = 1;
  kept: string;
  feed!: Feed;
  restarts: string[] = [];
  shortened: Shortened[] = [];
  turned: { why: string; open: string[] }[] = [];
  keeps = 0;
  /** Set until the synchronous stretch that sent text has ended: a write in it would hold the text back. */
  private sentText = false;
  private seq = 0;
  lost = false;
  /** Set to 1: the log answers a place of an older epoch with a reset to that very place; counts those answers. */
  exact = 0;
  private lives = 0;
  private made = 0;

  constructor(o: Parameters<typeof fresh>[0] = { session }) {
    this.fresh = (at) => fresh({ ...o, ...(at ? { from: at } : {}) });
    this.kept = JSON.stringify(begun(this.fresh(), { epoch: 1, seq: 0 }));
    this.wake();
  }
  private fresh: (at?: At) => ReturnType<typeof fresh>;

  /** Begun at the session's open the first time; after that, from what was stored. */
  wake() {
    const woke = this.feed !== undefined;
    this.feed?.end();
    const life = ++this.lives;
    const alive = () => this.lives === life;
    this.options = () => ({
      send: (call) => {
        if (!alive()) return new Promise(() => {});
        if (call.to === "message" && call.intent.op !== "post" && call.intent.op !== "update" && call.intent.op !== "delete") {
          this.sentText = true;
          queueMicrotask(() => void (this.sentText = false));
        }
        return this.slack.send(call).then((outcome) => (alive() ? outcome : new Promise<Outcome>(() => {})));
      },
      log: async (after) => {
        if (this.lost) throw new Error("the log is not reached");
        // As the session log answers: a place of an older epoch is good below the first seq a later one wrote.
        const end = this.log.at(-1)?.seq ?? 0;
        if (this.exact && after.epoch < this.epoch && ++this.exact < 50) return { reset: { epoch: this.epoch, seq: after.seq } };
        if (after.epoch < this.epoch && after.seq >= this.first) return { reset: { epoch: this.epoch, seq: this.first - 1 } };
        if (after.seq > end) return { reset: { epoch: this.epoch, seq: end } };
        const events = this.log.filter((e) => e.seq > after.seq);
        return { epoch: this.epoch, events: events.slice(0, 3), more: events.length > 3 };
      },
      keep: (kept) => {
        expect(this.sentText, "nothing is stored in an event that sent text").toBe(false);
        expect(kept.cursor, "what is stored is in the log").toBeLessThanOrEqual(this.log.at(-1)?.seq ?? 0);
        this.keeps += 1;
        this.kept = JSON.stringify(kept);
      },
      fresh: this.fresh,
      card,
      restarted: (why, shortened) => {
        this.restarts.push(why);
        this.shortened.push(...shortened);
      },
      turned: (why, open) => void this.turned.push({ why, open }),
      woke,
    });
    this.feed = new Feed(JSON.parse(this.kept) as Kept, this.options());
  }
  options!: () => FeedOptions;

  /** The first seq the epoch the log is in wrote. */
  private first = 1;

  /** Another writer takes the log, in a later epoch, from `from` on: what the log held from there is replaced. */
  turn(from = (this.log.at(-1)?.seq ?? 0) + 1) {
    this.epoch += 1;
    this.first = from;
    this.log = this.log.filter((e) => e.seq < from);
    this.seq = from - 1;
  }

  /** Events as the host numbers them. */
  number(events: Reported[], from = this.seq): FedEvent[] {
    return events.map((e, i) => ({ ...e, seq: from + i + 1, id: `ev_${++this.made}` }));
  }

  /** A batch said to the writer beside its append, which the log has not answered. */
  early(events: Reported[]): FedEvent[] {
    const batch = this.number(events);
    this.seq += batch.length;
    this.feed.events(this.epoch, batch);
    return batch;
  }

  /** The log takes a batch and says so. */
  hold(batch: FedEvent[]) {
    this.log.push(...batch);
    this.seq = Math.max(this.seq, batch.at(-1)!.seq);
    this.feed.committed(this.epoch, batch.at(-1)!.seq);
  }

  /** The log takes a batch and its word of it reaches nobody: no object was there. */
  miss(events: Reported[]) {
    const batch = this.number(events);
    this.log.push(...batch);
    this.seq = batch.at(-1)!.seq;
  }

  /** Said, appended and acknowledged, each a little after the other. */
  async append(events: Reported[]) {
    const batch = this.early(events);
    await tick(5);
    this.hold(batch);
    await tick(5);
  }

  /** Live text of a block, in deltas of one word, after the last event said. */
  async stream(block: string, words: string[], from = 0) {
    let offset = from;
    for (const word of words) {
      this.feed.deltas(this.epoch, [{ type: "message.delta", turnId: "t1", data: { blockId: block, text: word }, offset, afterSeq: this.seq }]);
      offset += word.length;
      await tick(60);
    }
  }

  async settle() {
    await tick(120_000);
    return this.slack.shown;
  }
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const words = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `w${from + i} `);
const w = (from: number, to: number) => words(from, to).join("").trim();

const ev = (type: string, data: unknown, turnId = "t1"): Reported => ({ type, turnId, data });
const asked = ev("message.received", { input: "[Slack: from Ann (<@U1>) in #eng, mentions you]\nhello" });
const said = (block: string, from: number, to: number) => ev("message.completed", { blockId: block, text: words(from, to).join("") });
const tool = (n: number) => [ev("tool.started", { callId: `c${n}`, toolName: `t${n}`, input: {} }), ev("tool.completed", { callId: `c${n}`, output: "ok" })];
const done = ev("turn.completed", {});
const died = ev("turn.failed", { error: { code: "runtime_failed", message: "the harness died", detail: "gone" } });

/** What a thread shows that was only ever given this log: no early batch, no live text. */
async function fromLog(log: FedEvent[]): Promise<string[]> {
  const world = new World();
  world.hold(log);
  return world.settle();
}

beforeEach(() => void vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

describe("the feed: before the log has answered", () => {
  it("text goes out as it comes, and the fold is stored between blocks only", async () => {
    const world = new World();
    await world.append([asked]);
    const before = world.keeps;
    await world.stream("b1", words(1, 10));
    await tick(2_000);
    expect(world.slack.shown).toEqual([`${w(1, 10)} (streaming)`]);
    expect(world.keeps, "not inside a block").toBe(before);
    await world.append([said("b1", 1, 10), done]);
    expect(await world.settle()).toEqual([w(1, 10)]);
    expect((JSON.parse(world.kept) as Kept).cursor).toBe(3);
    expect(world.restarts).toEqual([]);
  });

  it("the status and the reply's start leave on the event; a file is not shown before the log holds what caused it", async () => {
    const world = new World();
    const first = world.early([asked]);
    expect(world.slack.calls.map((c) => c.to), "the status in the event itself").toEqual(["session"]);
    await tick(1);
    expect(world.slack.calls.map((c) => (c.to === "message" ? c.intent.op : c.to)), "the start at the fold's next step, before Slack or the log answers").toEqual(["session", "start"]);
    await tick(500);
    world.hold(first);
    await tick(500);
    expect(world.slack.calls, "and are not sent again when it does").toHaveLength(2);
    await world.stream("b1", words(1, 5));
    const made = world.slack.messages.length;
    const batch = world.early([said("b1", 1, 5), ev("attachment.shared", { attachment: { id: "at_1", name: "t99.png", bytes: 5 }, caption: null, title: null, alt: null })]);
    await tick(2_000);
    expect(world.slack.messages.length, "the file waits for the log").toBe(made);
    world.hold(batch);
    await world.append([done]);
    expect(await world.settle()).toEqual([w(1, 5), "t99"]);
  });

  it("a turn the log never comes to hold: its reply is closed as it stands, and nothing is left thinking", async () => {
    const world = new World();
    world.early([asked]);
    await world.stream("b1", words(1, 5));
    await tick(1_000);
    expect(world.slack.shown).toEqual([`${w(1, 5)} (streaming)`]);
    expect(world.slack.status).toBe("processing");
    await world.settle();
    expect(world.restarts).toEqual(["unheld"]);
    expect(world.slack.shown, "what a person saw stays, and the stream is ended").toEqual([w(1, 5)]);
    expect(world.slack.status, "the session's status is taken back").toBe("active");
    expect(world.feed.stands).toEqual({ seq: 0, busy: false });
  });

  it("a card on the open reply goes out early", async () => {
    const world = new World();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    await world.append([said("b1", 1, 5)]);
    const batch = world.early([tool(1)[0]!]);
    await tick(1_500);
    expect(world.slack.shown.join(" ")).toContain("t1");
    world.hold(batch);
    await world.append([tool(1)[1]!, done]);
    expect(await world.settle()).toEqual(await fromLog(world.log));
  });

  it("deltas wait for the event they follow, and a lost one is made up at the block's end", async () => {
    const world = new World();
    await world.append([asked]);
    const all = words(1, 9);
    const at = (i: number) => all.slice(0, i).join("").length;
    const delta = (i: number, afterSeq: number): FedDelta => ({ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: all[i]! }, offset: at(i), afterSeq });
    // After an event that has not come: held.
    world.feed.deltas(1, [delta(0, 2)]);
    await tick(1_000);
    expect(world.slack.shown.join(" ")).not.toContain("w1");
    await world.append([ev("usage.recorded", { costUsd: null, usedTokens: null })]);
    await tick(2_000);
    expect(world.slack.shown).toEqual(["w1 (streaming)"]);
    // The same delta twice, one lost (w4), and what follows the gap.
    world.feed.deltas(1, [delta(1, 2), delta(1, 2), delta(2, 2), delta(4, 2), delta(5, 2)]);
    await tick(2_000);
    expect(world.slack.shown).toEqual(["w1 w2 w3 (streaming)"]);
    // The block whole, as the host answers a reader that lost its place.
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: all.slice(0, 7).join("") }, offset: 0, whole: true, afterSeq: 2 }]);
    await tick(2_000);
    expect(world.slack.shown).toEqual([`${w(1, 7)} (streaming)`]);
    await world.append([said("b1", 1, 9), done]);
    expect(await world.settle()).toEqual([w(1, 9)]);
  });
});

describe("the feed: Slack ends holding what the log holds", () => {
  /** A turn that streamed ten words and holds them, then goes on in an early batch the log has not answered. */
  async function begun2() {
    const world = new World();
    await world.append([asked]);
    await world.stream("b1", words(1, 10));
    await world.append([said("b1", 1, 10)]);
    return world;
  }

  it("an append the log refuses: what it showed goes", async () => {
    const world = await begun2();
    world.early([...tool(1)]);
    await world.stream("b2", words(11, 15));
    await tick(1_000);
    expect(world.slack.shown, "shown before the log answered").toEqual([`${w(1, 15)} t1 (streaming)`]);
    // The log never takes the batch; the platform ends the turn in the log.
    await tick(4 * UNHELD_AFTER_MS);
    expect(world.restarts).toEqual(["unheld"]);
    expect(world.shortened, "and it is said that a message a person saw gets shorter").toEqual([{ message: "t1.1", from: 50, to: 31 }]);
    world.hold(world.number([died], 2));
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.slack.shown.join(" ")).not.toMatch(/w11|t1\b/);
    expect(world.slack.shown.join(" ")).toContain(w(1, 10));
  });

  it("an append that is late: nothing is dropped, and nothing waits for it but what must", async () => {
    const world = await begun2();
    const batch = world.early([...tool(1)]);
    await world.stream("b2", words(11, 15));
    const second = world.early([said("b2", 11, 15), done]);
    await tick(1.5 * UNHELD_AFTER_MS);
    expect(world.slack.shown[0], "text and the card did not wait").toContain(`${w(1, 15)} t1`);
    world.hold(batch);
    world.hold(second);
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.restarts).toEqual([]);
    expect((JSON.parse(world.kept) as Kept).cursor).toBe(6);
  });

  it("a late append while the log cannot be reached: the writer waits", async () => {
    const world = await begun2();
    const batch = world.early([...tool(1), done]);
    (world as unknown as { lost: boolean }).lost = true;
    await tick(10 * UNHELD_AFTER_MS);
    expect(world.restarts).toEqual([]);
    (world as unknown as { lost: boolean }).lost = false;
    world.hold(batch);
    expect(await world.settle()).toEqual(await fromLog(world.log));
  });

  it("a batch said again with other events, after the Computer restarted", async () => {
    const world = await begun2();
    world.early([...tool(1)]);
    await world.stream("b2", words(11, 15));
    await tick(2_000);
    expect(world.slack.shown[0]).toContain("w15");
    // The Computer lost that batch and what the host said after it; the host says what it now has from seq 3.
    const again = world.number([...tool(2), said("b3", 21, 25), done], 2);
    world.feed.events(1, again);
    await tick(5);
    expect(world.restarts).toEqual(["resent"]);
    world.hold(again);
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.slack.shown.join(" ")).not.toMatch(/w1[1-5]|t1\b/);
    expect(world.slack.shown.join(" ")).toContain(`${w(21, 25)} t2`);
  });

  it("another generation of the session takes the log over", async () => {
    const world = await begun2();
    world.early([...tool(1)]);
    await world.stream("b2", words(11, 15));
    await tick(2_000);
    // A newer generation appended from seq 3; the old one's batch is refused. Its late words change nothing.
    world.turn(3);
    const theirs = world.number([died, ev("message.received", { input: "[Slack: from Ann (<@U1>) in #eng, mentions you]\nagain" }, "t2"), ev("message.completed", { blockId: "b9", text: words(31, 35).join("") }, "t2"), ev("turn.completed", {}, "t2")], 2);
    world.hold(theirs);
    world.feed.events(1, world.number([said("b2", 11, 15)], 4));
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b2", text: "w16 " }, offset: 25, afterSeq: 4 }]);
    world.feed.committed(1, 5);
    expect(await world.settle()).toEqual(await fromLog(world.log));
    // Nor does what the old one says later: a block of its own, or that its log holds more than the log does.
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b8", text: "w16 " }, offset: 0, whole: true, afterSeq: 6 }]);
    world.feed.committed(1, 50);
    await tick(50);
    world.early([ev("message.received", { input: "[Slack: from Ann (<@U1>) in #eng, mentions you]\nmore" }, "t3"), ev("message.completed", { blockId: "b7", text: "w41 " }, "t3")]);
    await tick(5_000);
    expect(world.slack.shown.join(" ")).not.toMatch(/w16/);
    expect(world.feed.cursor).toEqual({ epoch: 2, seq: 6 });
    expect(world.restarts).toEqual(["epoch"]);
    expect(world.slack.shown.join(" ")).not.toMatch(/w1[1-6]|t1\b/);
    expect(world.slack.shown.join(" ")).toContain(w(31, 35));
    // A turn of the log's own epoch that the log never comes to hold: its reply began on the event, and is closed as it stands.
    expect(world.slack.shown.at(-1)).toBe("w41 (streaming)");
    await world.settle();
    expect(world.restarts).toEqual(["epoch", "unheld"]);
    expect(world.slack.shown.at(-1)).toBe("w41");
    expect((JSON.parse(world.kept) as Kept).epoch).toBe(2);
  });

  it("the object is evicted inside a block: the text comes back with the block", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    await world.stream("b2", words(11, 15));
    await tick(2_000);
    const seen = world.slack.shown.join(" ");
    expect(seen).toContain(w(11, 15));
    world.wake();
    // Deltas go on from where the host is; the one who took them is gone.
    await world.stream("b2", words(16, 18), words(11, 15).join("").length);
    await tick(5_000);
    // What a person has seen does not get shorter: the message stands as it was until the block is whole.
    expect(world.slack.shown.join(" ")).toEqual(seen);
    await world.append([said("b2", 11, 18)]);
    await tick(5_000);
    expect(world.slack.shown.join(" ")).toContain(w(11, 18));
    await world.append([done]);
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.slack.shown.join(" ")).toContain(w(11, 18));
  });

  it("the object is evicted inside the reply's first block, when what it kept does not know the message was made: its words stay", async () => {
    // Nothing is stored in the event that begins the reply, nor inside a block: what is kept has made no call.
    const world = new World();
    const first = world.early([asked]);
    await world.stream("b1", words(1, 5));
    world.hold(first);
    await tick(2_000);
    expect((JSON.parse(world.kept) as Kept).saved.fold.n).toBe(0);
    const seen = world.slack.shown.join(" ");
    expect(seen).toContain(w(1, 5));
    world.wake();
    await tick(5_000);
    // The start is said again and Slack answers with the message it has: that is no reason to write it as begun.
    expect(world.slack.shown.join(" ")).toEqual(seen);
    await world.append([said("b1", 1, 5), done]);
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.slack.shown).toEqual([w(1, 5)]);
  });

  it("the log is taken twice from the same seq, each past what was kept: each fold's messages are its own", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    await tick(2_000);
    world.turn(3);
    world.hold(world.number([said("b3", 21, 25)]));
    await tick(2_000);
    // Before the second fold is stored the log is taken again, from the same place.
    world.turn(3);
    world.hold(world.number([said("b4", 31, 35), done]));
    await world.settle();
    const keys = world.slack.calls.flatMap((c) => (c.to === "message" && (c.intent.op === "start" || c.intent.op === "post") ? [c.key ?? c.message] : []));
    expect(new Set(keys).size, "no fold's first message is taken for another's").toBe(3);
    expect(world.slack.shown).toEqual([`${w(1, 10)} t1`, w(21, 25), w(31, 35)]);
  });

  it("the object is evicted with an early batch folded: the log gives it again", async () => {
    const world = await begun2();
    const batch = world.early([...tool(1), said("b2", 11, 15), done]);
    await tick(20);
    world.wake();
    world.hold(batch);
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.slack.shown.join(" ")).toContain(w(11, 15));
  });

  it("a reset to the very place that was kept, in a later epoch: the log is asked from there in that epoch, not again and again", async () => {
    const world = await begun2();
    await tick(2_000);
    const at = (JSON.parse(world.kept) as Kept).cursor;
    world.epoch = 2;
    world.exact = 1;
    world.wake();
    await world.settle();
    expect(world.exact, "one reset answered").toBe(2);
    expect(world.restarts).toEqual(["reset"]);
    expect(world.feed.cursor).toEqual({ epoch: 2, seq: at });
  });

  it("a later epoch replaced events the kept fold holds: it begins with nothing where the log still agrees, and folds all that follows", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    await tick(2_000);
    expect((JSON.parse(world.kept) as Kept).cursor).toBe(4);
    // Epoch 2 wrote from seq 3: the tool the fold holds is not in the log any more.
    world.turn(3);
    // Said early, its seqs follow the fold's: only the log can say they are not what follows it.
    const theirs = world.early([...tool(2), said("b3", 21, 25), done]);
    await tick(20);
    expect(world.slack.shown.join(" ")).not.toContain("w21");
    world.hold(theirs);
    await world.settle();
    expect(world.restarts).toEqual(["reset"]);
    expect(world.feed.cursor).toEqual({ epoch: 2, seq: 6 });
    // What the old fold had open is closed as it stood, and the fold that began after it wrote its own message.
    expect(world.slack.shown).toEqual([`${w(1, 10)} t1`, `${w(21, 25)} t2`]);
  });

  it("a reset past what was kept: every message the old fold had open is closed as it stands, before the next fold sends", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    await world.stream("b2", words(11, 15));
    await tick(2_000);
    const seen = `${w(1, 15)} t1`;
    expect(world.slack.shown).toEqual([`${seen} (streaming)`]);
    world.turn(3);
    const from = world.slack.calls.length;
    world.hold(world.number([said("b3", 21, 25), done]));
    await world.settle();
    expect(world.restarts).toEqual(["reset"]);
    const after = world.slack.calls.slice(from);
    expect(after[0], "the stop comes first, and carries nothing").toMatchObject({ to: "message", message: "t1.1", intent: { op: "stop", chunks: [] } });
    const first = world.slack.messages[0]!;
    expect(after.filter((c) => c.to === "message" && "ts" in c.intent && c.intent.ts === "1.1").map((c) => c.to === "message" && c.intent.op), "nothing else is sent to it").toEqual(["stop"]);
    expect(first.open).toBe(false);
    expect(world.slack.shown).toEqual([seen, w(21, 25)]);
  });

  it("a reset past what was kept, with kept text that was not sent yet: it goes with the stop, once", async () => {
    const world = new World();
    await world.append([asked]);
    await world.append([said("b1", 1, 10)]);
    await tick(15);
    // Kept with the event, and written at the next flush: the log is taken before that.
    const batch = world.early([said("b2", 11, 15)]);
    world.hold(batch);
    await tick(1);
    expect((JSON.parse(world.kept) as Kept).cursor).toBe(3);
    expect(world.slack.shown.join(" ")).not.toContain("w1");
    // Live text of a block the log never comes to hold: not kept, so it does not go with the stop.
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b9", text: " w99 " }, offset: 0, afterSeq: 3 }]);
    world.turn(3);
    const from = world.slack.calls.length;
    world.hold(world.number([said("b3", 21, 25), done]));
    await world.settle();
    expect(world.restarts).toEqual(["reset"]);
    const mine = world.slack.calls.slice(from).filter((c) => c.to === "message" && c.message === "t1.1");
    expect(mine.map((c) => c.to === "message" && c.intent.op), "one stop, and nothing else").toEqual(["stop"]);
    expect(JSON.stringify(mine[0])).toContain("w11");
    expect(world.slack.messages[0]!.open).toBe(false);
    expect(world.slack.shown).toEqual([w(1, 15), w(21, 25)]);
  });

  /** A reset past what was kept while kept text of the open reply has not been sent: the stop that carries it is out when the object goes. */
  async function closing(o?: ConstructorParameters<typeof World>[0]) {
    const world = new World(o);
    await world.append([asked]);
    await world.append([said("b1", 1, 10)]);
    await tick(15);
    const batch = world.early([said("b2", 11, 15)]);
    world.hold(batch);
    await tick(1);
    world.turn(3);
    return world;
  }
  const closes = (world: World) => world.slack.calls.filter((c) => c.to === "message" && (c.intent.op === "stop" || c.intent.op === "update" || c.intent.op === "post") && JSON.stringify(c).includes("w11"));
  const owedOf = (world: World) => (JSON.parse(world.kept) as Kept).owed ?? [];

  for (const [how, gone] of [
    ["before the stop leaves it", "lose"],
    ["after the stop reached Slack, before its answer", "deaf"],
  ] as const) {
    it(`the object is evicted ${how}, the stop carrying kept text: the one that wakes puts the text in Slack, once`, async () => {
      const world = await closing();
      world.slack[gone] = (c) => c.to === "message" && c.intent.op === "stop";
      world.hold(world.number([said("b3", 21, 25), done]));
      for (let i = 0; i < 2_000 && !owedOf(world).length; i++) await tick(1);
      expect(owedOf(world), "the closing fold is stored with the fresh one").toHaveLength(1);
      world.slack[gone] = undefined;
      const keeps = world.keeps;
      world.wake();
      expect(world.keeps, "no write of its own").toBe(keeps);
      await world.settle();
      expect(world.slack.messages[0]!.open).toBe(false);
      expect(world.slack.shown).toEqual([w(1, 15), w(21, 25)]);
      expect(world.slack.messages[0]!.text.match(/w11\b/g), "once").toHaveLength(1);
      expect(owedOf(world), "and is owed no more").toEqual([]);
      // An object that wakes again finds nothing to close.
      const calls = world.slack.calls.length;
      world.wake();
      await world.settle();
      expect(world.slack.calls.length).toBe(calls);
    });
  }

  it("an edit-mode message is owed too: evicted with its closing write out, the one that wakes writes it", async () => {
    const world = await closing({ session, streaming: false });
    world.slack.lose = (c) => c.to === "message" && (c.intent.op === "update" || c.intent.op === "post") && JSON.stringify(c).includes("w11");
    world.hold(world.number([said("b3", 21, 25), done]));
    for (let i = 0; i < 2_000 && !owedOf(world).length; i++) await tick(1);
    expect(owedOf(world)).toHaveLength(1);
    world.slack.lose = undefined;
    world.wake();
    await world.settle();
    expect(closes(world).length).toBeGreaterThan(0);
    expect(world.slack.shown).toEqual([w(1, 15), w(21, 25)]);
    expect(owedOf(world)).toEqual([]);
  });

  it("a reset past what was kept with a message open says so: kept text of replaced events may go out with the close", async () => {
    const world = await closing();
    world.hold(world.number([said("b3", 21, 25), done]));
    await world.settle();
    expect(world.turned).toEqual([{ why: "reset", open: ["t1.1"] }]);
  });

  for (const evicted of [false, true]) {
    it(`an object that wakes into a quiet thread and gives its fold up${evicted ? ", and is evicted before the close leaves it" : ""}: the fold is owed until its close is answered, not after`, async () => {
      const world = new World();
      await world.append([asked]);
      await world.stream("b1", words(1, 5));
      await world.append([said("b1", 1, 5), ...tool(1)]);
      await tick(2_000);
      // Another writer replaced the log's end, and nothing follows it.
      world.turn(world.log.at(-1)!.seq);
      if (evicted) world.slack.lose = (c) => c.to === "message" && c.intent.op === "stop";
      world.wake();
      if (evicted) {
        for (let i = 0; i < 2_000 && !owedOf(world).length; i++) await tick(1);
        expect(owedOf(world)).toHaveLength(1);
        world.slack.lose = undefined;
        world.wake();
      }
      await world.settle();
      expect(world.slack.messages[0]!.open).toBe(false);
      expect(owedOf(world), "no event comes to store the fold again, and still the close's answer takes it out").toEqual([]);
      const calls = world.slack.calls.length;
      world.wake();
      await world.settle();
      expect(world.slack.calls.slice(calls), "the next object has nothing to close").toEqual([]);
    });
  }

  it("an object that wakes after a finished turn sends nothing", async () => {
    for (const streaming of [true, false]) {
      const world = new World({ session, streaming });
      await world.append([asked]);
      await world.stream("b1", words(1, 10));
      await world.append([said("b1", 1, 10), ...tool(1)]);
      await world.stream("b2", words(11, 15));
      await world.append([said("b2", 11, 15), done]);
      await world.settle();
      const calls = world.slack.calls.length;
      const shown = world.slack.shown;
      world.wake();
      await world.settle();
      expect(world.slack.calls.slice(calls), `streaming ${streaming}`).toEqual([]);
      expect(world.slack.shown).toEqual(shown);
      expect(world.turned).toEqual([]);
    }
  });

  it("an object that wakes with a message open finds the log in a later epoch: it says the message may get shorter", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    await world.stream("b2", words(11, 15));
    await tick(2_000);
    world.turn();
    world.miss([said("b2", 11, 12), done]);
    world.wake();
    await world.settle();
    expect(world.turned).toEqual([{ why: "epoch", open: ["t1.1"] }]);
    expect(world.restarts).toEqual([]);
  });

  it("an object that wakes with every message closed finds the log in a later epoch: it says nothing", async () => {
    const world = await begun2();
    await world.append([done]);
    await tick(5_000);
    world.turn();
    world.miss([ev("message.received", { input: "[Slack: from Ann (<@U1>) in #eng, mentions you]\nagain" }, "t2")]);
    world.wake();
    await world.settle();
    expect(world.feed.cursor.epoch).toBe(2);
    expect(world.turned).toEqual([]);
  });

  it("an object that wakes with nothing open, or finds the log as it was, says nothing", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    world.miss([said("b2", 11, 12)]);
    world.wake();
    await tick(2_000);
    world.turn();
    world.miss([done]);
    world.feed.committed(world.epoch, 6);
    await world.settle();
    expect(world.turned).toEqual([]);
  });

  it("a reset past what was kept, with the reply's append still out: the stream is stopped after it", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    await world.stream("b2", words(11, 12));
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b2", text: "w13 " }, offset: 8, afterSeq: 4 }]);
    const sent = world.slack.calls.length;
    for (let i = 0; i < 2_000 && world.slack.calls.length === sent; i++) await tick(1);
    const out = world.slack.calls.at(-1)!;
    expect(world.slack.calls.length, "an append has left").toBe(sent + 1);
    expect(out.to === "message" && out.intent.op, "and is not answered yet").toBe("append");
    world.turn(3);
    world.hold(world.number([said("b3", 21, 25), done]));
    await world.settle();
    expect(world.slack.messages[0]!.open).toBe(false);
    expect(world.slack.shown[0]).toContain(w(1, 13));
    expect(world.slack.shown[1]).toBe(w(21, 25));
  });

  it("the object is evicted after the fresh fold is stored and before the old stream is stopped: it is stopped once, by the one that wakes", async () => {
    const world = await begun2();
    await world.append([...tool(1)]);
    await world.stream("b2", words(11, 12));
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b2", text: "w13 " }, offset: 8, afterSeq: 4 }]);
    await tick(600);
    world.turn(3);
    world.slack.lose = (c) => c.to === "message" && c.intent.op === "stop" && c.intent.ts === "1.1";
    world.hold(world.number([said("b3", 21, 25), done]));
    const owed = () => (JSON.parse(world.kept) as Kept).owed ?? [];
    for (let i = 0; i < 2_000 && !owed().length; i++) await tick(1);
    world.slack.lose = undefined;
    expect(owed().map((o) => o.calls.map((c) => c.to === "message" && c.intent.op)), "the fold that was given up, with its stop out, stored with the fresh fold").toEqual([["stop"]]);
    expect((JSON.parse(world.kept) as Kept).epoch).toBe(2);
    expect(world.slack.messages[0]!.open, "the stop has not been sent").toBe(true);
    world.wake();
    await world.settle();
    const stops = world.slack.calls.filter((c) => c.to === "message" && c.intent.op === "stop" && c.intent.ts === "1.1");
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ intent: { chunks: [] } });
    expect(world.slack.messages[0]!.open).toBe(false);
    expect(world.slack.shown[0]).toContain(w(1, 13));
    expect(world.slack.shown[1]).toBe(w(21, 25));
    expect(owed(), "and is owed no more").toEqual([]);
  });

  it("the object wakes after the log took events nobody was there to hear of: it reads the log once", async () => {
    const world = await begun2();
    world.feed.end();
    world.miss([...tool(1), said("b2", 11, 15), done]);
    world.wake();
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.slack.shown.join(" ")).toContain(w(11, 15));
    expect(world.feed.cursor.seq).toBe(6);
  });

  it("at the session's open the log is not read: the first batch said early is folded at once", async () => {
    const reads: At[] = [];
    const world = new World();
    const o = world.options();
    world.feed.end();
    world.feed = new Feed(JSON.parse(world.kept) as Kept, { ...o, woke: false, log: (after) => (reads.push(after), o.log(after)) });
    world.early([asked]);
    expect(reads).toEqual([]);
  });

  it("a later epoch replaced only what was folded since the keep: the kept fold goes on from the log", async () => {
    const world = await begun2();
    await world.stream("b2", words(11, 15));
    world.early([said("b2", 11, 15)]);
    await tick(2_000);
    world.turn(3);
    world.hold(world.number([said("b3", 21, 25), done]));
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.restarts).toEqual(["epoch"]);
    expect(world.feed.cursor).toEqual({ epoch: 2, seq: 4 });
  });

  it("the fold begins again from what was kept, which does not know a message Slack has: that message is closed as it stands", async () => {
    const world = new World();
    const ask = world.early([asked]);
    // Begun and streaming, and not kept: a block is open.
    await world.stream("b1", words(1, 5));
    world.hold(ask);
    await tick(5);
    await world.append([ev("tool.started", { callId: "c1", toolName: "t1", input: {} })]);
    await tick(2_000);
    expect(world.feed.cursor.seq, "kept before the message was made").toBeLessThan(2);
    expect(Object.keys((JSON.parse(world.kept) as Kept).saved.fold.msgs)).toEqual([]);
    expect(world.slack.shown).toEqual([`${w(1, 5)} t1 (streaming)`]);
    // Another generation takes the log from its start and runs another turn: nothing in the log makes that message.
    world.turn(1);
    const from = world.slack.calls.length;
    const next = (e: Reported): Reported => ({ ...e, turnId: "t2" });
    world.hold(world.number([asked, said("b3", 21, 25), done].map(next)));
    await world.settle();
    expect(world.restarts).toEqual(["reset"]);
    expect(world.shortened, "nothing a person saw is taken back").toEqual([]);
    const first = world.slack.messages[0]!;
    expect(first.open, "not left streaming").toBe(false);
    expect(world.slack.shown, "and no shorter").toEqual([`${w(1, 5)} t1`, w(21, 25)]);
    const to = world.slack.calls.slice(from).flatMap((c) => (c.to === "message" && "ts" in c.intent && c.intent.ts === "1.1" ? [c.intent] : []));
    expect(to, "one stop, which carries nothing").toMatchObject([{ op: "stop", chunks: [] }]);
  });

  it("a batch is said again with a message made since the keep, and the log makes that message again: it may get shorter, and that is said", async () => {
    const world = new World();
    // The reply begins on the event; the log holds that event when the block has live text, and nothing is kept in it.
    const ask = world.early([asked]);
    await world.stream("b1", words(1, 5));
    world.hold(ask);
    await tick(5);
    const shown: string[] = [];
    const send = world.slack.send;
    world.slack.send = (call) => {
      const sent = send(call);
      shown.push(world.slack.shown.join("|"));
      return sent;
    };
    // The Computer says the batch again, numbered anew; the block's text is in the log only when the block has ended.
    const again = world.early([ev("tool.started", { callId: "c1", toolName: "t1", input: {} })]).map((e) => ({ ...e, id: `${e.id}x` }));
    world.feed.events(world.epoch, again);
    world.hold(again);
    await tick(3_000);
    expect(world.restarts).toEqual(["resent"]);
    expect(world.shortened, "not known to get shorter: it is closed as it stands").toEqual([]);
    expect(world.turned, "and may, when the log makes it again").toEqual([{ why: "resent", open: ["t1.1"] }]);
    expect(shown, "as it does here: written whole from a log that does not hold the block yet").toContain("t1");
    world.hold(world.number([said("b1", 1, 5), ...tool(1).slice(1), done]));
    await world.settle();
    expect(world.slack.shown).toEqual([`${w(1, 5)} t1`]);
  });

  it("the log is past the place that was read, in a place the log lost: it begins at the log's end", async () => {
    const world = await begun2();
    world.log.splice(1);
    world.feed.committed(1, 3);
    await tick(1_000);
    expect(world.restarts).toEqual(["reset"]);
    expect(world.feed.cursor).toEqual({ epoch: 1, seq: 1 });
  });

  it("a later epoch replaced what the log held after the keep, with nothing said early: the kept fold goes on", async () => {
    const world = await begun2();
    await world.stream("b2", words(11, 15));
    // Held by the log, and not kept: a block is open.
    await world.append([ev("tool.started", { callId: "c1", toolName: "t1", input: {} })]);
    expect(world.feed.cursor.seq).toBe(2);
    world.turn(3);
    world.hold(world.number([said("b3", 21, 25), done]));
    expect(await world.settle()).toEqual(await fromLog(world.log));
    expect(world.restarts).toEqual(["reset"]);
    expect(world.feed.cursor).toEqual({ epoch: 2, seq: 4 });
  });

  it("a turn ends with a block open: its text stays, and the fold is kept", async () => {
    const world = new World();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    await tick(2_000);
    await world.append([died]);
    await world.settle();
    expect(world.slack.shown.join(" ")).toContain(w(1, 5));
    expect(world.slack.shown.join(" ")).not.toContain("(streaming)");
    expect(world.feed.cursor.seq).toBe(2);
  });

  it("the log says it holds more while a read is out: the read is made again", async () => {
    const world = new World();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    // The log answers from what it held when it was asked, a little later.
    const slow = new Feed(JSON.parse(world.kept) as Kept, {
      ...world.options(),
      log: async (after) => {
        const events = world.log.filter((e) => e.seq > after.seq);
        await new Promise((r) => setTimeout(r, 20));
        return { epoch: 1, events, more: false };
      },
    });
    world.feed.end();
    world.feed = slow;
    world.hold(world.number([said("b1", 1, 5)]));
    await tick(5);
    world.hold(world.number([done], 2));
    await tick(5_000);
    expect(world.slack.shown).toEqual([w(1, 5)]);
    expect(slow.cursor.seq).toBe(3);
  });

  it("a read of the log that fails is made again", async () => {
    const world = new World();
    await world.append([asked]);
    world.lost = true;
    world.hold(world.number([said("b1", 1, 5), done]));
    await tick(50);
    expect(world.slack.shown).not.toEqual([w(1, 5)]);
    world.lost = false;
    await tick(2 * READ_AGAIN_MS);
    expect(world.slack.shown).toEqual([w(1, 5)]);
  });

  it("a batch with a gap in it: what was folded of it is still asked about", async () => {
    const world = new World();
    await world.append([asked]);
    const batch = world.number([...tool(1), done]);
    world.feed.events(1, [batch[0]!, batch[2]!]);
    await tick(4 * UNHELD_AFTER_MS);
    expect(world.restarts).toEqual(["unheld"]);
  });

  describe("live text said again", () => {
    const again = (afterSeq: number): FedDelta => ({ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: "w1 " }, offset: 0, whole: true, afterSeq });
    async function told() {
      const world = new World();
      await world.append([asked]);
      await world.stream("b1", words(1, 5));
      return world;
    }

    it("after its block ended: dropped", async () => {
      const world = await told();
      await world.append([said("b1", 1, 5)]);
      await tick(5_000);
      const calls = world.slack.calls.length;
      world.feed.deltas(1, [again(1)]);
      await tick(5_000);
      expect(world.slack.calls.length).toBe(calls);
      await world.append([done]);
      expect(await world.settle()).toEqual(await fromLog(world.log));
    });

    it("after its turn ended: dropped", async () => {
      const world = await told();
      await world.append([said("b1", 1, 5), done]);
      await tick(5_000);
      world.feed.deltas(1, [again(1)]);
      expect(await world.settle()).toEqual([w(1, 5)]);
    });

    it("to a writer that woke after its turn ended: dropped", async () => {
      const world = await told();
      await world.append([said("b1", 1, 5), done]);
      await tick(5_000);
      world.wake();
      world.feed.deltas(1, [again(1)]);
      expect(await world.settle()).toEqual([w(1, 5)]);
    });
  });

  it("a Show that was ended sends nothing more, and hears nothing", async () => {
    const world = await begun2();
    world.early([...tool(1)]);
    await world.stream("b2", words(11, 13));
    // Two more words, and the append that carries the first is out when the batch is said again.
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b2", text: "w14 " }, offset: 12, afterSeq: 4 }]);
    const sent = world.slack.calls.length;
    for (let i = 0; world.slack.calls.length === sent && i < 400; i++) await tick(5);
    expect(JSON.stringify(world.slack.calls.at(-1)), "the append is out, and not answered").toContain("w14");
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b2", text: "w15 " }, offset: 16, afterSeq: 4 }]);
    const again = world.number([...tool(2), done], 2);
    world.feed.events(1, again);
    expect(world.restarts).toEqual(["resent"]);
    const from = world.slack.calls.length;
    world.hold(again);
    await world.settle();
    expect(JSON.stringify(world.slack.calls.slice(from)), "the word the ended Show still held is never sent").not.toContain("w15");
  });

  it("deltas held for an event that does not come are bounded: the oldest go, and the block's end makes them up", async () => {
    const world = new World();
    await world.append([asked]);
    const all = words(1, 2_100);
    let offset = 0;
    for (const word of all) {
      world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: word }, offset, afterSeq: 2 }]);
      offset += word.length;
    }
    expect((world.feed as unknown as { waiting: unknown[] }).waiting.length).toBe(2_000);
    await world.append([ev("usage.recorded", { costUsd: null, usedTokens: null })]);
    await tick(2_000);
    expect(world.slack.shown.join(" "), "the first hundred are gone, so the rest continue nothing").not.toMatch(/w\d/);
    await world.append([said("b1", 1, 2_100), done]);
    await world.settle();
    expect(world.slack.shown.join(" ")).toContain("w2100");
  });

  it("a writer that woke takes no live text from before the place it was kept at", async () => {
    const world = new World();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    await world.append([said("b1", 1, 5)]);
    await tick(2_000);
    expect(world.feed.cursor.seq).toBe(2);
    world.wake();
    const calls = world.slack.calls.length;
    // The block that ended before the keep, its first word said again: this state does not know the block ended.
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: "w1 " }, offset: 0, whole: true, afterSeq: 1 }]);
    await tick(5_000);
    expect(world.slack.calls.slice(calls)).toEqual([]);
    await world.append([done]);
    expect(await world.settle()).toEqual([w(1, 5)]);
    expect(JSON.stringify(world.slack.messages).replaceAll("\\n", " ").match(/\bw1\b/g), "the word is there once").toEqual(["w1"]);
  });

  it("live text of an epoch the log is not in is dropped", async () => {
    const world = new World();
    await world.append([asked]);
    for (const epoch of [0, 2]) world.feed.deltas(epoch, [{ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: "w9 " }, offset: 0, afterSeq: 1 }]);
    await tick(5_000);
    expect(world.slack.shown.join(" ")).not.toContain("w9");
    world.feed.deltas(1, [{ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: "w1 " }, offset: 0, afterSeq: 1 }]);
    await tick(5_000);
    expect(world.slack.shown).toEqual(["w1 (streaming)"]);
  });

  it("a delta that waits for its event holds back no other block's", async () => {
    const world = new World();
    await world.append([asked]);
    world.feed.deltas(1, [
      { type: "reasoning.delta", turnId: "t1", data: { blockId: "b0", text: "w9 " }, offset: 0, afterSeq: 7 },
      { type: "message.delta", turnId: "t1", data: { blockId: "b1", text: "w1 " }, offset: 0, afterSeq: 1 },
    ]);
    await tick(2_000);
    expect(world.slack.shown.join(" ")).toContain("w1");
  });
});

// ---- the recorded fixtures ----

const DIR = path.join(import.meta.dirname, "../../../computer/src/runner/replay/fixtures");
type Entry = { at: number } & ({ in: "event"; event: FedEvent } | { in: "delta"; delta: Reported } | { in: "source" } | { out: string });
interface Fixture {
  kind?: string;
  entries: Entry[];
}
const options = (fx: Fixture) => ({ session: { ...session, ...(fx.kind === "channel" ? { channel: true, branch: "main" } : {}) } }) as Parameters<typeof fresh>[0];

/** The fold given the fixture's records as they came. */
async function direct(fx: Fixture) {
  const slack = new Slack();
  const show = new Show(fresh(options(fx)), { send: slack.send });
  const r = reader();
  for (const e of fx.entries) {
    if (!("in" in e) || e.in === "source") continue;
    await tick(Math.max(0, START + e.at - Date.now()));
    for (const input of read(r, e.in === "event" ? e.event : e.delta, { card })) show.give(input as ShowInput);
  }
  await tick(600_000);
  show.end();
  return slack;
}

/** The same through the feed: each event said early and acknowledged `lag` ms later, each delta stamped as the host stamps it. */
async function fed(fx: Fixture, lag: number) {
  const world = new World(options(fx));
  const lengths = new Map<string, number>();
  let seq = 0;
  for (const e of fx.entries) {
    if (!("in" in e) || e.in === "source") continue;
    await tick(Math.max(0, START + e.at - Date.now()));
    if (e.in === "event") {
      seq = e.event.seq;
      world.feed.events(1, [e.event]);
      const event = e.event;
      setTimeout(() => world.hold([event]), lag);
      continue;
    }
    const data = e.delta.data as { blockId?: string; text?: string } | null;
    const block = typeof data?.text === "string" ? data.blockId : undefined;
    const offset = block === undefined ? undefined : (lengths.get(block) ?? 0);
    if (block !== undefined) lengths.set(block, offset! + data!.text!.length);
    world.feed.deltas(1, [{ ...e.delta, ...(offset === undefined ? {} : { offset }), afterSeq: seq }]);
  }
  await tick(600_000);
  world.feed.end();
  return world;
}

describe("the feed: the recorded fixtures end as the fold alone leaves them", () => {
  for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()) {
    const fx = JSON.parse(readFileSync(path.join(DIR, file), "utf8")) as Fixture;
    it(file.replace(".json", ""), async () => {
      const want = (await direct(fx)).state;
      vi.setSystemTime(START);
      for (const lag of [3, 400]) {
        const world = await fed(fx, lag);
        expect(world.slack.state, `acknowledged after ${lag} ms`).toEqual(want);
        expect(world.restarts).toEqual([]);
        expect((JSON.parse(world.kept) as Kept).cursor, "stored up to the log's end").toBe(world.log.at(-1)?.seq ?? 0);
        vi.setSystemTime(START);
      }
    });
  }
});
