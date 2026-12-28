import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Reported } from "../../../computer/contracts/slack/journal-records.js";
import { NOT_BEGUN_MS, REREAD_MOST_MS, REREAD_MS, REREAD_SLOWEST_MS, type ThreadOpen } from "../src/actors/thread-writer/contract.js";
import { Fed } from "../src/actors/thread-writer/fed.js";
import type { At, FedEvent, Kept } from "../src/actors/thread-writer/feed.js";
import type { Sends } from "../src/actors/thread-writer/show.js";
import { STEPS, bind, erase, read } from "../src/actors/thread-writer/store.js";
import { type Call, Dispatch, type Outcome } from "../src/durable/dispatch.js";
import { migrate } from "../src/durable/migrations.js";
import type { Sql } from "../src/durable/sql.js";
import { sqlite } from "./fixtures/sqlite.js";

/**
 * The feed in the thread writer's object (design 029, S4): one fold of the session the row shows, whose calls go to
 * Slack when the platform holds the thread and are only said (`shadow.call`) when it does not.
 */

const START = Date.parse("2026-12-28T12:00:00Z");
const thread = { team: "T1", channel: "C1", ts: "1700000000.000100" };
const about = { facts: { cwd: "/w", key: "C1-1.0", mode: "default" }, title: "A thread", starter: "U1" };
const open = (over: Partial<ThreadOpen> = {}): ThreadOpen => ({ org: "org_1", machine: "m_1", session: "ses_a", surface: { id: "sf_1", thread }, epoch: 1, dispatched: 1, head: over.seq ?? 0, about, ...over });

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const words = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `w${from + i} `);
const ev = (type: string, data: unknown): Reported => ({ type, turnId: "t1", data });
const asked = ev("message.received", { input: "[Slack: from Ann (<@U1>) in #eng, mentions you]\nhello" });
const said = (block: string, from: number, to: number) => ev("message.completed", { blockId: block, text: words(from, to).join("") });
const done = ev("turn.completed", {});

class World {
  sql: Sql = sqlite();
  log: FedEvent[] = [];
  epoch = 1;
  /** What reached Slack: the platform's dispatch. */
  sent: Call[] = [];
  postOutcome?: Outcome;
  uploadOutcome?: Outcome;
  emitted: { event: string; fields: Record<string, unknown> }[] = [];
  placed = 0;
  levels = 0;
  /** What the dispatch made since it was last level, which it keeps as the row is kept: an object that wakes has it. */
  created: { key: string; call: Call; id: string }[] = [];
  /** How often the log was read. */
  reads = 0;
  /** How many of the next reads of the log fail. */
  fails = 0;
  /** How often a call that failed for good was handed over to be recorded in the log. */
  lost = 0;
  fed!: Fed;
  /** What the dispatch recorded of its creates: it is stored, so an object that wakes has it. */
  private n = 0;
  private ids = 0;

  constructor() {
    migrate(this.sql, STEPS);
    this.wake();
  }

  /** The object evicted and begun again: all it has is its row. */
  wake(real?: Dispatch) {
    const answer = (call: Call, id?: string): Promise<Outcome> => {
      this.sent.push(call);
      return new Promise((resolve) => setTimeout(() => resolve(call.method === "chat.postMessage" && this.postOutcome ? this.postOutcome : { type: "done", ...(id ? { id } : {}) }), 40));
    };
    const dispatch: Sends & Pick<Dispatch, "level" | "unlevel" | "accounted"> = {
      level: () => {
        this.levels += 1;
        this.created = [];
      },
      unlevel: () => this.created,
      accounted: (key, id) => {
        this.created = this.created.filter((m) => m.key !== key || m.id !== id);
      },
      create: (_key, call) => {
        const id = `1.${++this.ids}`;
        this.created.push({ key: _key, call, id });
        return answer(call, id);
      },
      repeat: (call) => answer(call),
      once: (call) => answer(call),
      aside: (call) => answer(call),
      apart: async () => this.uploadOutcome ?? { type: "done", id: "F1" },
    };
    this.fed = new Fed({
      sql: this.sql,
      emit: (event, fields) => void this.emitted.push({ event, fields: (fields ?? {}) as Record<string, unknown> }),
      log: async (_session, after: At) => {
        this.reads++;
        if (this.fails-- > 0) throw new Error("the log is not reached");
        const end = this.log.at(-1)?.seq ?? 0;
        if (after.seq > end) return { reset: { epoch: this.epoch, seq: end } };
        const events = this.log.filter((e) => e.seq > after.seq);
        return { epoch: this.epoch, events, more: false };
      },
      place: () => (this.placed++, { dispatch: real ?? dispatch, slack: { upload: () => async () => ({ did: "done" }) } }),
      stored: async () => null,
      lost: async () => (this.lost++, { type: "done" }),
      card: (spec) => {
        if (spec === null) throw new Error("bad card");
        return { text: "card", blocks: [] };
      },
    });
  }

  open(input = open()) {
    this.sql.transaction(() => {
      const was = read(this.sql);
      if (bind(this.sql, input)) return;
      this.fed.opened(input.session, was === null, input.head, input.turnId);
    });
  }

  /** The session is deleted, as the object's `erase` does it. */
  async erase() {
    const left = this.fed.leave();
    // The answers of the closes it waits for.
    await tick(1_000);
    await left;
    erase(this.sql);
    this.fed.end();
  }

  /** What the log came to hold and the thread was never told: the feed's calls were lost. */
  lose(events: Reported[]) {
    this.log.push(...events.map((e) => ({ ...e, seq: ++this.n, id: `ev_${this.n}` })));
  }

  /** The alarm `open` armed, as the object runs it: true when it is set again. */
  async alarm(): Promise<boolean> {
    return (await this.wait()) > 0;
  }

  /** The same: how long from now it is set again, 0 when it is not. */
  async wait(): Promise<number> {
    const again = this.fed.reread();
    await tick(5_000);
    return again;
  }

  get caughtUp() {
    return this.emitted.filter((e) => e.event === "thread.caught_up").map((e) => e.fields.events);
  }

  /** The platform takes the thread, as S7 will: the generation rises and the fold of the holder before is dropped. */
  take() {
    this.sql.exec("UPDATE thread SET holder = 'platform', generation = generation + 1, fold = NULL WHERE k = 1");
  }

  async append(events: Reported[], session = "ses_a") {
    const batch = events.map((e) => ({ ...e, seq: ++this.n, id: `ev_${this.n}` }));
    this.fed.events({ session, epoch: this.epoch, events: batch });
    await tick(5);
    this.log.push(...batch);
    this.fed.committed({ session, epoch: this.epoch, seq: this.n });
    await tick(5);
  }

  async stream(block: string, text: string[], session = "ses_a") {
    let offset = 0;
    for (const word of text) {
      this.fed.deltas({ session, epoch: this.epoch, deltas: [{ type: "message.delta", turnId: "t1", data: { blockId: block, text: word }, offset, afterSeq: this.n }] });
      offset += word.length;
      await tick(60);
    }
  }

  async turn(from: number, to: number) {
    await this.append([asked]);
    await this.stream("b1", words(from, to));
    await this.append([said("b1", from, to), done]);
    await tick(5_000);
  }

  get shadow() {
    return this.emitted.filter((e) => e.event === "shadow.call").map((e) => e.fields);
  }

  /** The model text Slack was sent. */
  get text(): string {
    return JSON.stringify(this.sent).match(/\bw\d+\b/g)?.join(" ") ?? "";
  }
}

beforeEach(() => void vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

describe("the feed in the thread writer", () => {
  it.each([0, 20])("waits for a slow stop and card before resuming after %i ms", async (delay) => {
    const world = new World();
    world.open();
    world.take();
    world.wake();
    await world.append([asked, said("b1", 1, 10)]);
    await tick(100);
    await world.append([ev("card.posted", { card: { id: "cd_a", spec: {} } })]);
    await tick(delay);
    await world.append([said("b2", 11, 20), done]);
    await tick(3000);
    expect(world.sent.map((c) => c.method).filter((m) => ["chat.startStream", "chat.stopStream", "chat.postMessage"].includes(m)))
      .toEqual(["chat.startStream", "chat.stopStream", "chat.postMessage", "chat.startStream", "chat.stopStream"]);
  });

  it.each(["failed", "unknown", "upload"])("resumes after a %s outcome without overtaking the close", async (outcome) => {
    const world = new World();
    world.open();
    world.take();
    world.wake();
    const failure = { type: "failed", code: "refused" } as const;
    if (outcome === "upload") world.uploadOutcome = failure;
    else world.postOutcome = outcome === "unknown" ? { type: "unknown" } : failure;
    const item = outcome === "upload"
      ? ev("attachment.shared", { attachment: { id: "at_a", name: "doc", bytes: 1 } })
      : ev("card.posted", { card: { id: "cd_a", spec: {} } });
    await world.append([asked, said("b1", 1, 10), item, said("b2", 11, 20), done]);
    await tick(3000);
    expect(world.sent.map((c) => c.method).filter((m) => ["chat.startStream", "chat.stopStream"].includes(m)))
      .toEqual(["chat.startStream", "chat.stopStream", "chat.startStream", "chat.stopStream"]);
  });

  it("counts a refused card on catch-up and reads the rest of the log", async () => {
    const world = new World();
    world.open();
    world.lose([asked, ev("card.posted", { card: { id: "cd_old", spec: null } }), said("b1", 1, 10), done]);
    await world.alarm();
    expect(world.emitted).toContainEqual({ event: "thread.card_refused", fields: { gateway_session_id: "ses_a", card_id: "cd_old", reason: "render_failed" } });
    expect(world.shadow.some((c) => c.method === "chat.stopStream")).toBe(true);
  });

  it.each([100, 800])("a stop crossing into a whole-only block after %i ms names both sides of the boundary", async (delay) => {
    const world = new World();
    world.open();
    await world.append([asked]);
    await world.stream("a", ["start of the reply "]);
    await tick(delay);
    const a = "start of the reply " + "x".repeat(54);
    await world.append([
      ev("message.completed", { blockId: "a", text: a }),
      ev("message.completed", { blockId: "b", text: "OK" }),
      done,
    ]);
    await tick(1000);
    const writes = world.shadow.filter((r) => r.text_chars);
    const earlier = writes.at(-2)!;
    expect(earlier.last_item).toBe("a");
    expect(writes.at(-1)).toMatchObject({
      method: "chat.stopStream", first_item: "a", first_offset: earlier.last_offset, last_item: "b", last_offset: 2,
    });
    expect(world.shadow.reduce((n, r) => n + Number(r.text_chars ?? 0), 0)).toBe(a.length + 4);
  });

  it.each(["\n\n", "  ", "<no-reply/>"])("a stop names no block it carried nothing of: %j shows nothing", async (nothing) => {
    const world = new World();
    world.open();
    await world.append([asked]);
    await world.stream("a", words(1, 5));
    await world.append([said("a", 1, 30), ev("message.completed", { blockId: "b", text: nothing }), done]);
    await tick(3000);
    const a = words(1, 30).join("");
    expect(world.shadow.filter((r) => r.text_chars).at(-1)).toMatchObject({ method: "chat.stopStream", first_item: "a", last_item: "a", last_offset: a.length });
  });

  it("counts a block as it is shown, as the runner does: blank lines that lead it are not in its offsets", async () => {
    const world = new World();
    world.open();
    await world.append([asked]);
    await world.stream("a", ["\n\nHello ", "there"]);
    await world.append([ev("message.completed", { blockId: "a", text: "\n\nHello there" }), done]);
    await tick(3000);
    const writes = world.shadow.filter((r) => r.text_chars);
    expect(writes.at(-1)).toMatchObject({ last_item: "a", last_offset: "Hello there".length });
    expect(writes.reduce((n, r) => n + Number(r.text_chars), 0)).toBe("Hello there".length);
  });

  it("a write that carries the break between two blocks is not counted as the second block's alone", async () => {
    const world = new World();
    world.open();
    await world.append([asked]);
    await world.stream("a", words(1, 20));
    await tick(1000);
    await world.append([said("a", 1, 20)]);
    await tick(1000);
    // The clock cuts the second block where it stands at a paragraph's end: the fold holds that break back.
    await world.stream("b", ["para\n\n"]);
    await tick(700);
    world.fed.deltas({ session: "ses_a", epoch: world.epoch, deltas: [{ type: "message.delta", turnId: "t1", data: { blockId: "b", text: "second para" }, offset: 6, afterSeq: 3 }] });
    await tick(1000);
    await world.append([ev("message.completed", { blockId: "b", text: "para\n\nsecond para" }), done]);
    await tick(3000);
    const writes = world.shadow.filter((r) => r.last_item === "b");
    expect(writes[0]).toMatchObject({ first_item: "a", last_offset: 4 });
    // What the pipe's count check sums: the writes that lie in the block alone never exceed where it ends.
    const alone = writes.filter((r) => r.first_item === "b").reduce((n, r) => n + Number(r.text_chars), 0);
    expect(alone).toBeLessThanOrEqual(Number(writes.at(-1)!.last_offset));
    expect(writes.at(-1)!.last_offset).toBe(17);
  });

  it("while the runner writes the thread, sends nothing and says each call it would have made, without its text", async () => {
    const world = new World();
    world.open();
    await world.turn(1, 10);

    expect(world.sent).toEqual([]);
    expect(world.placed, "Slack is not even asked for").toBe(0);
    const methods = world.shadow.map((c) => c.method);
    expect(methods).toContain("chat.startStream");
    expect(methods).toContain("chat.stopStream");
    for (const call of world.shadow) expect(call).toMatchObject({ generation: 0, requested_at: expect.any(Number), session_key: "T1:C1:1700000000.000100", gateway_session_id: "ses_a" });
    // The runner's own calls of the turn are found by its id (pipe `slack_shadow`).
    expect(world.shadow.filter((c) => c.text_chars).every((c) => c.public_turn_id === "t1")).toBe(true);
    expect(JSON.stringify(world.emitted), "no text leaves the object").not.toMatch(/w\d/);

    // All of the block is covered, by where it lies: the calls' characters add up to it, and the last one ends at its end.
    const carried = world.shadow.filter((c) => c.text_chars);
    expect(carried.reduce((n, c) => n + (c.text_chars as number), 0)).toBe(words(1, 10).join("").length);
    expect(carried.at(-1)).toMatchObject({ offset_unit: "shown", last_item: "b1" });
    expect(carried[0]).toMatchObject({ first_item: "b1", first_offset: 0 });
    // Consecutive calls share a boundary in the filtered text.
    for (const [i, c] of carried.entries()) if (i) expect(c.first_offset).toBe(carried[i - 1]!.last_offset);
    expect(carried.at(-1)!.last_offset).toBe(words(1, 10).join("").length);

    // The fold is kept as it is when it sends: what a platform that held the thread would store.
    expect(read(world.sql)).toMatchObject({ cursor: 3, holder: "runner", generation: 0 });
    expect((read(world.sql)!.fold as Kept).cursor).toBe(3);
  });

  it("when the platform holds the thread, the same calls go to Slack and nothing is said of them", async () => {
    const shadowed = new World();
    shadowed.open();
    await shadowed.turn(1, 10);

    const world = new World();
    world.open();
    world.take();
    await world.turn(1, 10);

    expect(world.shadow).toEqual([]);
    expect(world.text).toBe(words(1, 10).join("").trim());
    // One fold, one sender: the same kinds of call in the same order. Not the same number of appends: shadow's calls
    // are answered at once, Slack's after a while, and text that came while a call was out goes with the next.
    const runs = (methods: string[]) => methods.filter((m, i) => m !== methods[i - 1]);
    expect(runs(world.sent.map((c) => c.method))).toEqual(runs(shadowed.shadow.map((c) => c.method as string)));
    expect(world.sent.length).toBeLessThanOrEqual(shadowed.shadow.length);
    expect(read(world.sql)).toMatchObject({ cursor: 3, holder: "platform", generation: 1 });
  });

  it("a thread that changes hands: the next turn is the new holder's, and nothing of the turn before is sent again", async () => {
    const world = new World();
    world.open();
    await world.turn(1, 10);
    const said = world.shadow.length;
    world.take();
    world.open();
    await world.turn(11, 15);

    expect(world.shadow.length, "shadow said nothing after it").toBe(said);
    expect(world.text).toBe(words(11, 15).join("").trim());
    expect(JSON.stringify(world.sent), "no id of shadow's reaches Slack").not.toContain("shadow.");
  });

  it("a thread taken in the middle of a message: what the old holder's fold still asks for is not sent", async () => {
    const world = new World();
    world.open();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    const said = world.shadow.length;
    world.take();
    await world.append([ev("message.completed", { blockId: "b1", text: words(1, 5).join("") }), done]);
    await tick(5_000);
    expect(world.shadow.length).toBe(said);
    expect(JSON.stringify(world.sent)).not.toContain("shadow.");
  });

  it("drops what is said of a session the thread does not show", async () => {
    const world = new World();
    world.open();
    await world.append([asked], "ses_b");
    await world.stream("b1", words(1, 5), "ses_b");
    await tick(5_000);
    expect(world.emitted).toEqual([]);
    expect(read(world.sql)).toMatchObject({ session: "ses_a", cursor: 0, fold: null });
  });

  it("another session's turn is refused: the writer's own session goes on, and nothing of the other is folded", async () => {
    const world = new World();
    world.open();
    world.take();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    world.open(open({ session: "ses_b", surface: { id: "sf_2", thread } }));
    await world.stream("b1", words(1, 3), "ses_b");
    await world.stream("b1", words(6, 9));
    await world.append([said("b1", 1, 9), done]);
    await tick(5_000);
    expect(world.text).toContain("w9");
    expect(read(world.sql)).toMatchObject({ session: "ses_a", cursor: 3 });
  });

  describe("a writer whose session is deleted", () => {
    it("sends and stores nothing more, whatever is still said of the session, and takes no turn again", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      await world.stream("b1", words(1, 5));
      await world.erase();
      const before = world.sent.length;
      await world.stream("b1", words(6, 9));
      await world.append([said("b1", 1, 9), done]);
      world.open();
      await tick(5_000);
      expect(world.sent.length).toBe(before);
      expect(read(world.sql)).toBeNull();
      expect(world.sql.exec("SELECT * FROM thread")).toEqual([]);
    });

    const stops = (world: World, from = 0) => world.sent.slice(from).filter((c) => c.method === "chat.stopStream").map((c) => c.args);

    it("deleted while a message streams: the stream is stopped once, as it stands, and only then is the writer forgotten", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      await world.stream("b1", words(1, 5));
      const before = world.sent.length;
      const shown = world.text;
      // More text comes in the same moment: it is not what Slack shows, and does not go with the stop.
      world.fed.deltas({ session: "ses_a", epoch: 1, deltas: [{ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: "w6 " }, offset: words(1, 5).join("").length, afterSeq: 1 }] });
      const erased = world.erase();
      await tick(1);
      expect(read(world.sql), "not forgotten before the stop is answered").not.toBeNull();
      await tick(5_000);
      await erased;
      expect(stops(world, before), "one stop, which carries nothing").toEqual([{ channel: "C1", ts: "1.1" }]);
      expect(world.sent.length).toBe(before + 1);
      expect(world.text, "nothing is added and nothing taken back").toBe(shown);
      expect(read(world.sql)).toBeNull();
      // What is said after is of a session that is gone.
      await world.append([said("b1", 1, 9), done]);
      await tick(5_000);
      expect(world.sent.length).toBe(before + 1);
    });

    it("deleted with a write to the stream out: the stop follows its answer", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      await world.stream("b1", words(1, 3));
      await tick(5_000);
      const before = world.sent.length;
      await world.stream("b1", words(4, 12).slice(0, 9));
      world.fed.deltas({ session: "ses_a", epoch: 1, deltas: [{ type: "message.delta", turnId: "t1", data: { blockId: "b1", text: "w13 " }, offset: words(1, 12).join("").length, afterSeq: 1 }] });
      const out = world.sent.length;
      const erased = world.erase();
      await tick(5_000);
      await erased;
      expect(out).toBeGreaterThan(before);
      expect(world.sent.slice(out).map((c) => c.method)).toEqual(["chat.stopStream"]);
      expect(read(world.sql)).toBeNull();
    });

    it("deleted after the object was evicted while a stream ran that it had not kept: the one that wakes stops it, from what the dispatch made", async () => {
      const world = new World();
      world.open();
      world.take();
      // The stream begins on the event, and the log holds that event only when the block has live text.
      world.fed.events({ session: "ses_a", epoch: 1, events: [{ ...asked, seq: 1, id: "ev_1" }] });
      await world.stream("b1", words(1, 5));
      world.lose([asked]);
      world.fed.committed({ session: "ses_a", epoch: 1, seq: 1 });
      await tick(2_000);
      expect(world.sent.map((c) => c.method)).toContain("chat.startStream");
      // Not kept with the message: a fold is not kept while a block has live text.
      expect(JSON.stringify(read(world.sql)?.fold)).not.toContain("1.1");
      world.wake();
      const [before, reads] = [world.sent.length, world.reads];
      await world.erase();
      expect(stops(world, before), "with nothing added").toEqual([{ channel: "C1", ts: "1.1" }]);
      expect(world.sent.length).toBe(before + 1);
      expect(world.reads).toBe(reads);
      expect(read(world.sql)).toBeNull();
    });

    it("deleted after the object was evicted with a message open: the one that wakes stops it, and reads no log", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      await world.stream("b1", words(1, 5));
      await world.append([said("b1", 1, 5)]);
      await tick(5_000);
      expect(read(world.sql)?.cursor).toBe(2);
      world.wake();
      const [before, reads] = [world.sent.length, world.reads];
      await world.erase();
      expect(stops(world, before), "with nothing added").toEqual([{ channel: "C1", ts: "1.1" }]);
      expect(world.sent.length).toBe(before + 1);
      expect(world.reads).toBe(reads);
      expect(read(world.sql)).toBeNull();
    });

    it("deleted with nothing open: nothing is sent", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.turn(1, 5);
      const before = world.sent.length;
      world.wake();
      await world.erase();
      expect(world.sent.length).toBe(before);
      expect(read(world.sql)).toBeNull();
    });

    it("deleted while the runner writes the thread: the stop is said, not sent", async () => {
      const world = new World();
      world.open();
      await world.append([asked]);
      await world.stream("b1", words(1, 5));
      const before = world.shadow.length;
      await world.erase();
      expect(world.sent).toEqual([]);
      expect(world.shadow.slice(before).map((c) => c.method)).toEqual(["chat.stopStream"]);
      expect(read(world.sql)).toBeNull();
    });

    it("deleted while its alarm reads the log: what the read brings is neither sent, stored nor said, the open stream is stopped as it stands, and the alarm is not set again", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      world.lose([said("b1", 1, 9), done]);
      await tick(REREAD_MS);
      const [before, said0] = [world.sent.length, world.emitted.length];
      const again = world.fed.reread();
      const erased = world.erase();
      await tick(5_000);
      expect(await again).toBe(0);
      await erased;
      expect(world.sent.slice(before)).toEqual([{ method: "chat.stopStream", args: { channel: "C1", ts: "1.1" } }]);
      expect(world.emitted.length).toBe(said0);
      expect(world.sql.exec("SELECT * FROM thread")).toEqual([]);
    });
  });

  describe("the first status and a stream's start leave on the event, before the log holds it", () => {
    const methods = (world: World) => world.sent.map((c) => c.method);
    const stops = (world: World) => world.sent.filter((c) => c.method === "chat.stopStream").map((c) => c.args);
    const statuses = (world: World) => world.sent.flatMap((c) => (c.method === "agents.sessions.setStatus" ? [c.args.status] : c.args.session_status ? [c.args.session_status] : []));
    /** A turn's first batch is said to the writer, and the log never comes to hold it. */
    const unheld = (world: World) => world.fed.events({ session: "ses_a", epoch: 1, events: [{ ...asked, seq: 1, id: "ev_1" }] });

    it("a reset below a busy keep clears the status when the replacement log is empty", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      await tick(2_000);
      expect(read(world.sql)?.cursor).toBe(1);
      world.log = [];
      world.epoch = 2;
      world.fed.committed({ session: "ses_a", epoch: 2, seq: 0 });
      await world.alarm();
      expect(stops(world)).toHaveLength(1);
      expect(statuses(world).at(-1)).toBe("active");
    });

    const recover = (world: World) => {
      const dispatch = new Dispatch(world.sql, {
        holds: () => true,
        find: async () => undefined,
        call: async (call) => {
          world.sent.push(call);
          return { did: "done", id: String(world.sent.length) };
        },
      });
      world.wake(dispatch);
      return dispatch;
    };

    it("a commit ahead of the wake read prevents a premature stop of its stream", async () => {
      const world = new World();
      world.open();
      world.take();
      const dispatch = recover(world);
      dispatch.ahead();
      await dispatch.create("ses_a/t1.1", { method: "chat.startStream", args: {} }, 1);
      recover(world);
      const first = world.fed.reread(); // empty snapshot, answer still out
      world.lose([asked]);
      world.fed.committed({ session: "ses_a", epoch: 1, seq: 1 });
      await tick(2_000);
      await first;
      expect(statuses(world)).not.toContain("active");
      expect(stops(world)).toEqual([]);
      expect(statuses(world).at(-1)).toBe("processing");
    });

    it("a later recorded start does not hide an earlier refused stream on replay", async () => {
      const world = new World();
      world.open();
      world.take();
      const dispatch = recover(world);
      dispatch.ahead();
      const start = { method: "chat.startStream", args: {} };
      await dispatch.create("ses_a/t1.1", start, 1);
      // Evicted again after the next start landed but before the queued stop of the first.
      world.lose([{ ...asked, turnId: "t2" }]);
      await dispatch.create("ses_a/t2.1", start, 1);
      recover(world);
      await world.alarm();
      expect(stops(world).map((a) => a.ts)).toEqual(["1"]);
      expect(statuses(world).at(-1)).toBe("processing");
    });

    it("a second wake with the log still empty does not clear the same stray twice", async () => {
      const world = new World();
      world.open();
      world.take();
      const dispatch = recover(world);
      dispatch.ahead();
      await dispatch.create("ses_a/t1.1", { method: "chat.startStream", args: {} }, 1);
      recover(world);
      await world.alarm();
      const next = recover(world);
      await world.alarm();
      expect(statuses(world)).toEqual(["active"]);
      expect(stops(world)).toHaveLength(1);
      expect(next.created("ses_a/t1.1")).toBe("1");
    });

    it("both are sent on the event", async () => {
      const world = new World();
      world.open();
      world.take();
      unheld(world);
      await tick(5);
      expect(methods(world)).toEqual(["agents.sessions.setStatus", "chat.startStream"]);
    });

    it("evicted with such a stream open, and the log never holds its turn: the object that wakes stops it once, as it stands", async () => {
      const world = new World();
      world.open();
      world.take();
      unheld(world);
      await tick(1_000);
      expect(read(world.sql)?.fold, "nothing of it is kept").toBeNull();

      world.wake();
      await world.alarm();
      expect(stops(world)).toEqual([{ channel: "C1", ts: "1.1" }]);
      expect(methods(world).filter((m) => m === "chat.startStream"), "and starts nothing").toHaveLength(1);
      expect(statuses(world), "and the status its turn left is taken back, once").toEqual(["processing", "active"]);
    });

    it("an object that wakes and finds no such stream says no status", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked, said("b1", 1, 5), done]);
      await tick(2_000);
      const before = statuses(world).length;

      world.wake();
      await world.alarm();
      await tick(1_000);
      expect(statuses(world).length).toBe(before);
    });

    it("evicted with such a stream open, and the log holds another turn that still runs: the stream is stopped and that turn's status stands", async () => {
      const world = new World();
      world.open();
      world.take();
      unheld(world);
      await tick(1_000);
      // One the agent may stay silent on: it opens no message of its own, so the stream stays a stray.
      world.lose([{ ...ev("message.received", { input: "[Slack: from Ann (<@U1>) in #eng, does not mention you]\nhello" }), turnId: "t2" }]);

      world.wake();
      await world.alarm();
      await tick(1_000);
      expect(stops(world).map((a) => a.ts)).toContain("1.1");
      expect(statuses(world).at(-1)).toBe("processing");
    });

    it("evicted with such a stream open, and the log holds its turn after all: the fold has the message, and it is not stopped as unknown", async () => {
      const world = new World();
      world.open();
      world.take();
      unheld(world);
      await tick(1_000);
      world.lose([asked, said("b1", 1, 9), done]);

      world.wake();
      await world.alarm();
      expect(stops(world).filter((a) => a.ts === "1.1")).toEqual([]);
      expect(world.text).toBe(words(1, 9).join("").trim());
    });

    it("a stream the kept fold knows is not stopped by the object that wakes", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      await world.stream("b1", words(1, 5));
      await world.append([said("b1", 1, 5), ev("tool.started", { callId: "c1", toolName: "t1", input: {} })]);
      await tick(2_000);
      const before = stops(world).length;

      world.wake();
      await world.alarm();
      expect(stops(world).length).toBe(before);
    });
  });

  it("an object that wakes with a message open and finds the log in a later epoch says the message may have got shorter", async () => {
    const world = new World();
    world.open();
    world.take();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    await world.append([said("b1", 1, 5), ev("tool.started", { callId: "c1", toolName: "t1", input: {} })]);
    await world.stream("b2", words(6, 9));
    await tick(2_000);
    expect((read(world.sql)!.fold as Kept | null)?.cursor, "kept with the message open").toBe(3);

    world.epoch = 2;
    world.wake();
    world.fed.committed({ session: "ses_a", epoch: 2, seq: 3 });
    await tick(5_000);
    const shortened = world.emitted.filter((e) => e.event === "thread.shortened");
    expect(shortened).toEqual([{ event: "thread.shortened", fields: { why: "epoch", known: false } }]);
  });

  it("an object evicted two blocks after it last kept leaves the message as it is until a block it did not hear before ends", async () => {
    const world = new World();
    world.open();
    world.take();
    await world.append([asked, ev("tool.started", { callId: "c1", toolName: "t1", input: {} }), ev("tool.completed", { callId: "c1", output: "ok" })]);
    await tick(2_000);
    await world.stream("b1", words(1, 5));
    // The next block's text is out before the log holds this one's end: the fold is not kept at it.
    const batch = [said("b1", 1, 5), ev("tool.preparing", { callId: "c2", toolName: "t2" }), ev("tool.started", { callId: "c2", toolName: "t2", input: {} }), ev("tool.completed", { callId: "c2", output: "ok" })].map((e) => ({ ...e, seq: ++world["n"], id: `ev_${world["n"]}` }));
    world.fed.events({ session: "ses_a", epoch: 1, events: batch });
    await world.stream("b2", words(6, 9));
    world.log.push(...batch);
    world.fed.committed({ session: "ses_a", epoch: 1, seq: world["n"] });
    await tick(1_000);
    expect(world.text, "Slack shows the second block's text").toContain("w9");
    expect(read(world.sql)!.cursor, "kept before the first block ended").toBe(3);

    world.wake();
    const before = world.sent.length;
    world.fed.deltas({ session: "ses_a", epoch: 1, deltas: [{ type: "message.delta", turnId: "t1", data: { blockId: "b2", text: "w10 " }, offset: words(6, 9).join("").length, afterSeq: 7 }] });
    await tick(5_000);
    // The first block's end and the tool after it are read back from the log. Written whole now, the message would lose w6 to w9.
    const wrote = () => world.sent.slice(before).filter((c) => c.method === "chat.update");
    expect(wrote(), "nothing is written over what a person has read").toEqual([]);

    await world.append([said("b2", 6, 10), done]);
    await tick(5_000);
    expect(JSON.stringify(wrote().at(-1)), "then it is written whole").toContain("w10");
  });

  it("the turn's last store levels the dispatch, and not a store before it", async () => {
    const world = new World();
    world.open();
    world.take();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    await world.append([said("b1", 1, 5), ev("tool.started", { callId: "c1", toolName: "t1", input: {} })]);
    await tick(2_000);
    expect((read(world.sql)!.fold as Kept).cursor, "kept in the middle of the turn").toBe(3);
    expect(world.levels).toBe(0);
    await world.append([ev("tool.completed", { callId: "c1", output: "ok" }), done]);
    await tick(5_000);
    expect(world.levels).toBeGreaterThan(0);
  });

  it("a feed made before the thread changed hands stores nothing after it", async () => {
    const world = new World();
    world.open();
    await world.append([asked]);
    await world.stream("b1", words(1, 5));
    world.take();
    const row = read(world.sql)!;
    // No call of the Computer's has reached the object since: the shadow's Feed is still the one it has.
    const batch = [said("b1", 1, 5), done].map((e) => ({ ...e, seq: ++world["n"], id: `ev_${world["n"]}` }));
    world.log.push(...batch);
    await tick(60_000);
    expect(read(world.sql)).toEqual(row);
    world.fed.committed({ session: "ses_a", epoch: 1, seq: world["n"] });
    await tick(5_000);
    expect(JSON.stringify(read(world.sql)!.fold ?? null), "the row holds no fold that names shadow's messages").not.toContain("shadow.");
  });

  it("a shadow call names the session and the turn, and its text ends where the block's event ended it", async () => {
    const world = new World();
    world.open();
    await world.append([asked]);
    await world.stream("b1", words(1, 3));
    // The deltas of w4 and w5 were lost: the block's event has them.
    await world.append([said("b1", 1, 5), done]);
    await tick(5_000);
    expect(world.shadow.every((c) => c.session_key === "T1:C1:1700000000.000100" && c.public_turn_id === "t1")).toBe(true);
    const carried = world.shadow.filter((c) => c.text_chars);
    expect(carried.at(-1)).toMatchObject({ offset_unit: "shown", last_item: "b1", last_offset: words(1, 5).join("").length });
  });

  it("a shadow call names its own turn: the close of one turn's message, made after the next began, counts against the first", async () => {
    const world = new World();
    world.open();
    // One batch, before the log has it: every call of the first turn waits for `committed`, and is made when the fold
    // is already in the second.
    await world.append([asked, said("b1", 1, 3), done, { ...asked, turnId: "t2" }, { ...said("b2", 4, 6), turnId: "t2" }, { ...done, turnId: "t2" }]);
    const stops = world.shadow.filter((c) => c.method === "chat.stopStream").map((c) => c.public_turn_id);
    expect(stops).toEqual(["t1", "t2"]);
    expect(world.shadow.every((c) => c.public_turn_id === "t1" || c.public_turn_id === "t2")).toBe(true);
  });

  it("a `delivery.failed` in the log does not come back through the writer: no call, no loss said, nothing recorded for it", async () => {
    const world = new World();
    world.open();
    world.take();
    await world.append([asked]);
    await world.stream("b1", words(1, 3));
    const failed = (kind: string, id: string | null) => ev("delivery.failed", { surfaceId: "sf_1", item: { kind, id }, code: "channel_not_found" });
    // In the turn, as the machine appends it for a call of this writer that was lost.
    await tick(5_000);
    let before = world.sent.length;
    await world.append([failed("message", "t1")]);
    await tick(5_000);
    expect(world.sent.length, "in a turn").toBe(before);
    await world.append([said("b1", 1, 3), done]);
    await tick(5_000);
    // And after it, read from the log by the alarm as by the feed.
    before = world.sent.length;
    await world.append([failed("card", "c1"), failed("notice", null)]);
    world.lose([failed("file", "at_1")]);
    await tick(REREAD_MS);
    await world.alarm();
    expect(world.sent.length, "after a turn").toBe(before);
    expect(world.lost).toBe(0);
    expect(world.emitted.filter((e) => e.event === "thread.lost" || e.event === "thread.shortened")).toEqual([]);
  });

  it("an owed `open` that comes after its turn says no message of it is still to open", async () => {
    const world = new World();
    world.open();
    world.take();
    await world.append([asked, said("b1", 1, 3), done]);
    await tick(5_000);
    const late = (seq: number) => world.sql.transaction(() => world.fed.opened("ses_a", false, seq));
    expect(late(0), "the fold has passed the turn and left it").toBe(false);
    expect(late(3), "the turn it announces is still to come").toBe(true);
    await world.append([asked]);
    expect(late(0), "a turn runs: what it opens may be got ahead").toBe(true);
  });

  describe("the alarm `open` armed (catch-up)", () => {
    it("two turns dispatched at one head: reading the first turn must not end the wait for the second", async () => {
      const world = new World();
      world.open(open({ dispatched: 1, seq: 0, head: 0, turnId: "t1" }));
      world.open(open({ dispatched: 2, seq: 0, head: 0, turnId: "t2" }));
      world.take();
      world.lose([asked, said("b1", 1, 3), done]);
      await tick(REREAD_MS);
      expect(await world.alarm()).toBe(true);
      world.wake();
      world.lose([asked, said("b2", 4, 6), done].map((event) => ({ ...event, turnId: "t2" })));
      await tick(REREAD_MS);
      expect(await world.alarm()).toBe(false);
      expect(world.text).toBe("w1 w2 w3 w4 w5 w6");
    });

    it("a last append followed by silence: the log is read, the thread shows the end of the turn, and the alarm is not set again", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      await world.stream("b1", words(1, 6));
      world.lose([said("b1", 1, 10), done]);
      await tick(REREAD_MS);
      expect(world.text, "Slack is behind the log").not.toContain("w10");

      expect(await world.alarm()).toBe(false);
      expect(world.text).toContain("w10");
      expect(world.caughtUp).toEqual([2]);
      expect(world.sent.map((c) => c.method)).toContain("chat.stopStream");
    });

    it("a read of the log that fails is said, once for each failure, and read again", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      world.lose([said("b1", 1, 10), done]);
      world.fails = 1;
      await tick(REREAD_MS);

      await world.alarm();
      expect(world.emitted.filter((e) => e.event === "thread.log_unread").map((e) => e.fields)).toEqual([{ epoch: 1, seq: 1, message: "Error: the log is not reached" }]);
      // The alarm is still set, and its next read has what this one did not.
      await tick(REREAD_MS);
      await world.alarm();
      expect(world.text).toContain("w10");
      expect(world.emitted.filter((e) => e.event === "thread.log_unread").length).toBe(1);
    });

    it("the same after an eviction: the object that the alarm woke reads from its stored cursor", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      world.lose([said("b1", 1, 10), done]);
      world.wake();

      expect(await world.alarm()).toBe(false);
      expect(world.text).toContain("w10");
      expect(world.emitted.find((e) => e.event === "thread.caught_up")?.fields, "an eviction is told apart from a lost call").toMatchObject({ woke: true });
      expect((read(world.sql)!.fold as Kept | null)?.cursor ?? read(world.sql)!.cursor).toBe(3);
    });

    it("an `open` that came late, after its turn: one read reaches the head, with no other input", async () => {
      const world = new World();
      world.lose([asked, said("b1", 1, 4), done]);
      world.open(open({ seq: 0 }));
      world.take();
      expect(await world.alarm()).toBe(false);
      expect(world.text).toContain("w4");
    });

    it("is set again while a turn runs, and reads nothing when the log was heard since the last one", async () => {
      const world = new World();
      world.open();
      await world.append([asked]);
      const reads = world.reads;
      expect(await world.alarm(), "heard within the window: no read").toBe(true);
      expect(world.reads).toBe(reads);
      await tick(REREAD_MS);
      expect(await world.alarm(), "silence: read").toBe(true);
      expect(world.reads).toBe(reads + 1);
      expect(world.caughtUp, "nothing was missed, nothing is said").toEqual([]);
      await world.append([said("b1", 1, 3), done]);
      expect(await world.alarm()).toBe(false);
    });

    it("waits for a turn that is not in the log yet, but not for ever; nor for one the log never ends", async () => {
      const world = new World();
      world.open();
      expect(await world.alarm()).toBe(true);
      await tick(NOT_BEGUN_MS);
      expect(await world.alarm()).toBe(false);

      const stuck = new World();
      stuck.open();
      await stuck.append([asked]);
      await tick(REREAD_MOST_MS - 60_000);
      expect(await stuck.alarm()).toBe(true);
      await tick(60_000);
      expect(await stuck.alarm()).toBe(false);
    });

    it("is set further off each time the log stays silent, up to five minutes, and near again once it is heard", async () => {
      const world = new World();
      world.open();
      await world.append([asked]);
      // `wait()` itself lets 5 s pass: the silence it measures is the time since the append.
      await tick(REREAD_MS);
      const waits: number[] = [];
      for (let n = 0; n < 8; n++) {
        const wait = await world.wait();
        waits.push(wait);
        await tick(wait - 5_000);
      }
      expect(waits.slice(0, 5).every((w, i) => i === 0 || w === 2 * waits[i - 1]!), `each twice the one before: ${waits}`).toBe(true);
      expect(waits[0]! >= REREAD_MS && waits[0]! < REREAD_MS + 100, `the first: ${waits[0]}`).toBe(true);
      expect(waits.at(-1)).toBe(REREAD_SLOWEST_MS);
      // A day of a turn the log never ends: hundreds of reads, not thousands.
      expect(Math.ceil(REREAD_MOST_MS / REREAD_SLOWEST_MS)).toBeLessThan(300);
      const reads = world.reads;
      await world.append([ev("tool.started", { callId: "c1", toolName: "t1", input: {} })]);
      expect(await world.wait(), "heard: not read, and looked at again soon").toBe(REREAD_MS);
      expect(world.reads).toBe(reads);
    });

    it("an `open` that finds the fold behind: reading the turn before does not end the wait for the one announced", async () => {
      const world = new World();
      world.open();
      world.take();
      await world.append([asked]);
      world.lose([said("b1", 1, 3), done]);
      world.open(open({ seq: 3 }));
      await tick(REREAD_MS);
      expect(await world.alarm(), "the turn before is read; the announced one is not in the log yet").toBe(true);
      world.lose([asked, said("b2", 4, 6), done]);
      await tick(REREAD_MS);
      expect(await world.alarm()).toBe(false);
      expect(world.text).toContain("w6");
    });

    it("an `open` that names an earlier turn's place too: both turns are shown, though nothing but the alarm tells of them", async () => {
      const world = new World();
      // The first turn's `open` never arrived, and the log holds that turn whole when the second is dispatched.
      world.lose([asked, said("b1", 1, 3), done]);
      world.open(open({ dispatched: 2, seq: 0, head: 3 }));
      world.take();
      expect(await world.alarm(), "the first is read; the second is not in the log yet").toBe(true);
      expect(world.text).toBe("w1 w2 w3");
      world.lose([asked, said("b2", 4, 6), done]);
      expect(await world.alarm()).toBe(false);
      expect(world.text).toBe("w1 w2 w3 w4 w5 w6");
    });

    it("a thread that shows no session reads nothing", async () => {
      const world = new World();
      expect(await world.alarm()).toBe(false);
      expect(world.reads).toBe(0);
    });
  });
});
