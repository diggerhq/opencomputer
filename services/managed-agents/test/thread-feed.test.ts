// What the Computer tells a session's thread writers (src/actors/computer/thread-feed.ts): each of its Slack threads,
// with what the writer's fold needs, and never in the way of the frame that caused it.

import { describe, expect, it } from "vitest";
import { ASKED_MOST, LIVE_MOST, ThreadFeed, slackThreads, WATCH_MS, WATCH_RENEW_MS } from "../src/actors/computer/thread-feed.js";
import type { CalvinApiSurface } from "../src/host-protocol/frames.js";
import type { CalvinSessionSpec } from "../src/host-protocol/session.js";
import type { SlackThread, ThreadOpen } from "../src/actors/thread-writer/contract.js";

const thread = { team: "T1", channel: "C1", ts: "1700000000.000100" };
const slack: CalvinApiSurface = { id: "sf_1", kind: "slack", link: { slack: thread, client: null }, since: "2026-12-28T00:00:00Z" };
const web: CalvinApiSurface = { id: "sf_2", kind: "web", link: { slack: null, client: "app" }, since: "2026-12-28T00:00:00Z" };
const child: CalvinApiSurface = { id: "sf_3", kind: "slack", link: { slack: { team: "T1", channel: "C1", ts: "1700000009.000900" }, client: null }, since: "2026-12-28T00:00:00Z" };
const own = { team: "T1", channel: "C1", ts: thread.ts };
const spec = { channel: "C1", threadTs: thread.ts, teamId: "T1", key: "T1:C1:1700000000.000100", sessionId: "cs_1", kind: "thread", title: "A thread", mode: "default", model: "claude-opus-5-6", owner: { slackUserId: "U1" } } as unknown as CalvinSessionSpec;

const W = "w".repeat(64);

function world(o: { gate?: Promise<void>; row?: string | null; own?: typeof own | null; fail?: boolean | string[] | ((input: unknown) => boolean); writer?: string | null; bound?: string | null | Error | (string | null | Error | Promise<string | null>)[] } = {}) {
  const said: { writer: string; what: string; input: unknown }[] = [];
  const waited: Promise<unknown>[] = [];
  const kept: [string, string][] = [];
  const owed: { session: string; writer: string | null; open: ThreadOpen }[] = [];
  // The outbox's slot per surface: the last one owed, until it is settled.
  const slots = new Map<string, ThreadOpen>();
  const answers = Array.isArray(o.bound) ? [...o.bound] : undefined;
  const asked: [SlackThread, string][] = [];
  let reads = 0;
  let dispatches = 0;
  let made = 0;
  let fail = o.fail ?? false;
  const clock = { now: 1_000_000 };
  const watched: [string, number][] = [];
  const say = (writer: string, what: string) => async (input: unknown) => {
    if (what === "open" && o.gate) await o.gate;
    if (fail === true || (typeof fail === "function" && fail(input)) || (Array.isArray(fail) && fail.includes(what))) throw new Error("the writer is not reached");
    said.push({ writer, what, input });
  };
  const feed = new ThreadFeed({
    organizationId: () => "org_1",
    machine: () => "m_1",
    writer: (id) => (made++, { open: say(id, "open"), events: say(id, "events"), deltas: say(id, "deltas"), committed: say(id, "committed") }),
    row: () => (reads++, o.row === undefined ? undefined : { surfaces: o.row, own: o.own === null ? undefined : (o.own ?? own), writer: o.writer === undefined ? W : o.writer }),
    bound: async (thread, session) => {
      asked.push([thread, session]);
      const answer = answers ? answers.shift() : (o.bound as string | null | Error | undefined);
      if (answer instanceof Error) throw answer;
      if (answer instanceof Promise) return answer;
      return answer ?? null;
    },
    dispatched: () => ++dispatches,
    keep: (session, writer) => void kept.push([session, writer]),
    owe: (session, writer, open) => {
      owed.push({ session, writer, open });
      slots.set(`${session}:${open.surface.id}`, open);
    },
    settled: (session, surface) => void slots.delete(`${session}:${surface}`),
    owed: (session, surface) => slots.get(`${session}:${surface}`),
    waitUntil: (promise) => void waited.push(promise),
    now: () => clock.now,
    watch: (session, until) => void watched.push([session, until]),
  });
  // What is waited for may hand over more to wait for (the answer of the Slack object, then the `open`).
  const settle = async () => {
    for (let n = 0; n < waited.length; n++) await waited[n];
  };
  return { feed, said, settle, clock, watched, reads: () => reads, made: () => made, kept, owed, slots, asked, mend: () => void (fail = false) };
}

const event = { id: "ev_1", seq: 5, createdAt: "2026-12-28T00:00:00Z", sessionId: "cs_1", turnId: "tn_1", type: "message.completed", actor: null, data: { blockId: "b1", text: "hello" } };

describe("the Computer's thread feed", () => {
  it("tells the session's Slack thread of a turn before it goes to the host, with what its fold needs to know", async () => {
    const w = world();
    w.feed.open("cs_1", spec, [web, slack], { epoch: 2, lastSeq: 7 }, W);
    await w.settle();
    expect(w.said).toEqual([
      {
        writer: W,
        what: "open",
        input: {
          org: "org_1",
          machine: "m_1",
          session: "cs_1",
          surface: { id: "sf_1", thread },
          epoch: 2,
          dispatched: 1,
          head: 7,
          seq: 7,
          about: { facts: { key: spec.key, mode: "default", model: "claude-opus-5-6" }, title: "A thread", starter: "U1" },
        },
      },
    ]);
  });

  it("passes events, the log's acknowledgement and live text on, a delta with its `afterSeq`", async () => {
    const w = world();
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, W);
    w.feed.events("cs_1", 2, [event]);
    w.feed.deltas("cs_1", 2, [{ type: "message.delta", sessionId: "cs_1", turnId: "tn_1", data: { blockId: "b2", text: "he" }, offset: 0, afterSeq: 5, at: 1000, hops: { h: 1010 } }, null as never]);
    w.feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.said.slice(1).map((s) => [s.what, s.input])).toEqual([
      ["events", { session: "cs_1", epoch: 2, events: [{ id: "ev_1", seq: 5, type: "message.completed", turnId: "tn_1", actor: null, data: event.data }] }],
      ["deltas", { session: "cs_1", epoch: 2, deltas: [{ type: "message.delta", turnId: "tn_1", data: { blockId: "b2", text: "he" }, offset: 0, afterSeq: 5 }] }],
      ["committed", { session: "cs_1", epoch: 2, seq: 5 }],
    ]);
    expect(w.reads(), "the row is not read for a session that was opened here").toBe(0);
    expect(w.made(), "one stub for the writer, so its calls arrive in the order they were said").toBe(1);
  });

  // The host sends live text only under a watch (computer/src/host/delta-link.ts). Found on the rig: every test here
  // hands the feed its deltas, and on a machine none came, because nobody had asked the host for them.
  it("asks the host for the session's live text from the turn's `open` until its stop, and again from a frame when the guard is half gone", async () => {
    const w = world();
    const delta = { type: "message.delta", turnId: "tn_1", data: { blockId: "b1", text: "he" }, offset: 0 };
    w.feed.open("cs_1", spec, [web, slack], { epoch: 2, lastSeq: 7 }, W);
    expect(w.watched).toEqual([["cs_1", 1_000_000 + WATCH_MS]]);
    // A frame while most of the watch is left asks nothing.
    w.clock.now += WATCH_MS - WATCH_RENEW_MS;
    w.feed.events("cs_1", 2, [event]);
    w.feed.deltas("cs_1", 2, [delta] as never);
    expect(w.watched).toHaveLength(1);
    w.clock.now += 1;
    w.feed.deltas("cs_1", 2, [delta] as never);
    expect(w.watched[1]).toEqual(["cs_1", w.clock.now + WATCH_MS]);
    w.clock.now += WATCH_RENEW_MS + 1;
    w.feed.events("cs_1", 2, [event]);
    expect(w.watched[2]).toEqual(["cs_1", w.clock.now + WATCH_MS]);
    // A later turn asks anew, whatever is left.
    w.feed.open("cs_1", spec, [web, slack], { epoch: 2, lastSeq: 9 }, W);
    expect(w.watched).toHaveLength(4);
    // A stopped session's watch is over: a frame with no `open` before it (a host that restarted) asks at once.
    w.feed.stopped("cs_1");
    w.feed.deltas("cs_1", 2, [delta] as never);
    w.feed.deltas("cs_1", 2, [delta] as never);
    expect(w.watched).toHaveLength(5);
    await w.settle();
  });

  it("asks while the claim is out, so the text kept for the writer is there to keep, and for a session whose object woke in the middle of a turn", async () => {
    let answer!: (id: string | null) => void;
    const w = world({ writer: null, bound: [new Promise<string | null>((resolve) => (answer = resolve))] });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 7 }, null);
    expect(w.watched).toEqual([["cs_1", 1_000_000 + WATCH_MS]]);
    w.clock.now += WATCH_RENEW_MS + 1;
    w.feed.events("cs_1", 2, [event]);
    expect(w.watched).toHaveLength(2);
    answer(W);
    await w.settle();
    // Nothing in memory, the row names the writer: the first frame asks.
    const woke = world({ row: JSON.stringify([slack]) });
    woke.feed.events("cs_1", 2, [event]);
    woke.feed.events("cs_1", 2, [event]);
    expect(woke.watched).toEqual([["cs_1", 1_000_000 + WATCH_MS]]);
    await woke.settle();
  });

  it("asks nothing of the host for a session with no Slack thread of its own", async () => {
    const w = world({ row: JSON.stringify([web]) });
    w.feed.open("cs_2", spec, [web, child], { epoch: 1, lastSeq: 0 }, null);
    w.feed.events("cs_2", 1, [event]);
    w.feed.deltas("cs_2", 1, [{ type: "message.delta", turnId: "tn_1", data: {}, offset: 0 }]);
    expect(w.watched).toEqual([]);
    await w.settle();
  });

  it("a session with no Slack thread tells nobody, and its row is read once", async () => {
    const w = world({ row: JSON.stringify([web]) });
    w.feed.events("cs_2", 1, [event]);
    w.feed.deltas("cs_2", 1, [{ type: "message.delta", turnId: "tn_1", data: {}, offset: 0 }]);
    w.feed.committed("cs_2", 1, 5);
    await w.settle();
    expect(w.said).toEqual([]);
    expect(w.reads()).toBe(1);
  });

  it("an object that woke in the middle of a turn finds the thread in the session's row", async () => {
    const w = world({ row: JSON.stringify([slack]) });
    w.feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.said).toEqual([{ writer: W, what: "committed", input: { session: "cs_1", epoch: 2, seq: 5 } }]);
  });

  it("only the session's own thread is told: not another thread among its surfaces, and none for a session with no thread of its own", async () => {
    const w = world();
    w.feed.open("cs_1", spec, [child, slack], { epoch: 2, lastSeq: 4 }, W);
    w.feed.open("cs_3", { ...spec, kind: "api", channel: undefined, threadTs: undefined, sessionId: "cs_3" } as unknown as CalvinSessionSpec, [child], { epoch: 1, lastSeq: 0 }, W);
    w.feed.events("cs_3", 1, [event]);
    await w.settle();
    expect(w.said.map((s) => [s.what, (s.input as ThreadOpen).surface.thread])).toEqual([["open", thread]]);
    // The same from the row, for an object that woke.
    const woke = world({ row: JSON.stringify([child, slack]) });
    woke.feed.committed("cs_1", 2, 5);
    const announced = world({ row: JSON.stringify([child]), own: null });
    announced.feed.committed("cs_3", 1, 5);
    await Promise.all([woke.settle(), announced.settle()]);
    expect(woke.said.map((s) => s.what)).toEqual(["committed"]);
    expect(announced.said).toEqual([]);
  });

  it("a writer that is not reached holds nothing up and throws nothing", async () => {
    const w = world({ fail: true });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, W);
    w.feed.events("cs_1", 2, [event]);
    await expect(w.settle()).resolves.toBeUndefined();
    expect(w.made()).toBe(1);
    w.feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.made(), "a stub whose call failed is not used again").toBe(2);
  });

  it("a failed `open` is owed, and no other call is: the writer reads the log for those", async () => {
    const w = world({ fail: true });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, W);
    w.feed.events("cs_1", 2, [event]);
    w.feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.owed.map((o) => [o.session, o.writer, o.open.seq, o.open.surface.id])).toEqual([["cs_1", W, 4, "sf_1"]]);
    expect(w.slots.size, "owed at the dispatch, and still").toBe(1);
    // Said again from the outbox: it throws while the writer is not reached, and is the same `open` when it is.
    await expect(w.feed.again("cs_1", W, w.owed[0]!.open)).rejects.toThrow();
    w.mend();
    await w.feed.again("cs_1", W, w.owed[0]!.open);
    expect(w.said).toEqual([{ writer: W, what: "open", input: w.owed[0]!.open }]);
  });

  it("a session whose row has no writer claims it beside the turn, keeps the id and opens; what the log took meanwhile is said after the open", async () => {
    const w = world({ bound: W });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    // The turn runs while the claim is out: nothing waits for it, and nothing is fed yet.
    w.feed.events("cs_1", 2, [event]);
    w.feed.committed("cs_1", 2, 5);
    expect(w.said).toEqual([]);
    await w.settle();
    expect(w.asked).toEqual([[thread, "cs_1"]]);
    expect(w.kept).toEqual([["cs_1", W]]);
    // `open` names the log's end at dispatch, and the last `committed` follows it: the writer reads 5 from the log now.
    expect(w.said.map((s) => [s.writer, s.what, (s.input as { seq?: number }).seq])).toEqual([
      [W, "open", 4],
      [W, "committed", 5],
    ]);
    w.feed.committed("cs_1", 2, 6);
    await w.settle();
    expect(w.said.map((s) => s.what)).toEqual(["open", "committed", "committed"]);
    expect(w.reads(), "the row is not read: the answer is remembered").toBe(0);
  });

  it("a claim that answers before the turn made anything is followed by no `committed` of its own", async () => {
    const w = world({ bound: W });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    await w.settle();
    expect(w.said.map((s) => s.what)).toEqual(["open"]);
  });

  it("a claim that fails is owed with its `open` and asked again: the turn is fed from its start", async () => {
    const w = world({ bound: [new Error("the Slack object is not reached"), new Error("nor now"), W] });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    w.feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.said).toEqual([]);
    expect(w.owed.map((o) => [o.session, o.writer, o.open.seq, o.open.surface.id])).toEqual([["cs_1", null, 4, "sf_1"]]);
    // The outbox: it throws while the claim does not answer, and is tried again.
    await expect(w.feed.again("cs_1", null, w.owed[0]!.open)).rejects.toThrow("nor now");
    await w.feed.again("cs_1", null, w.owed[0]!.open);
    expect(w.kept).toEqual([["cs_1", W]]);
    expect(w.said.map((s) => [s.writer, s.what, (s.input as { seq?: number }).seq])).toEqual([
      [W, "open", 4],
      [W, "committed", 5],
    ]);
  });

  it("the `open` is owed from the dispatch, so a Computer reset while its claim is out still opens the turn; the writer that has it settles it", async () => {
    const w = world({ bound: W });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    // Before any answer: a reset here leaves this, and the outbox asks and opens from the turn's start.
    expect(w.owed.map((o) => [o.writer, o.open.seq, o.open.surface.id])).toEqual([[null, 4, "sf_1"]]);
    w.feed.events("cs_1", 2, [event]);
    await w.feed.again("cs_1", null, w.owed[0]!.open);
    // The claim that was out answers too: the same `open` again, which the writer takes as one, and nothing stays owed.
    await w.settle();
    expect(w.said.map((s) => [s.what, (s.input as { seq?: number }).seq]), "nothing reaches the writer before its `open`").toEqual([
      ["open", 4],
      ["open", 4],
    ]);
    expect(w.slots.size).toBe(0);
    expect(w.owed.length).toBe(1);
  });

  it("an owed `open` asked again while a later turn's claim answers and opens: the earlier one is not said after it", async () => {
    let answer!: (id: string) => void;
    const w = world({ bound: [new Error("not reached"), new Promise<string | null>((resolve) => (answer = resolve)), W] });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    await w.settle();
    // The outbox asks again, and its claim is slow.
    const retry = w.feed.again("cs_1", null, w.owed[0]!.open);
    // The next turn is dispatched meanwhile: its claim answers and its `open` arrives, from the first turn's place.
    w.feed.open("cs_1", { ...spec, title: "Second" } as CalvinSessionSpec, [slack], { epoch: 2, lastSeq: 9 }, null);
    await w.settle();
    expect(w.slots.size).toBe(0);
    answer(W);
    await retry;
    await w.settle();
    expect(w.said.map((s) => [s.what, (s.input as ThreadOpen).seq, (s.input as ThreadOpen).about.title])).toEqual([["open", 4, "Second"]]);
    expect(w.slots.size).toBe(0);

    // The later turn's `open` did not arrive and is owed in the slot: the earlier one is still not said; the outbox says the later.
    let slow!: (id: string) => void;
    const f = world({ bound: [new Error("not reached"), new Promise<string | null>((resolve) => (slow = resolve)), W, W], fail: ["open"] });
    f.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    await f.settle();
    const early = f.feed.again("cs_1", null, f.owed[0]!.open);
    f.feed.open("cs_1", { ...spec, title: "Second" } as CalvinSessionSpec, [slack], { epoch: 2, lastSeq: 9 }, null);
    await f.settle();
    f.mend();
    slow(W);
    await early;
    expect(f.said).toEqual([]);
    const last = f.owed.at(-1)!;
    expect([last.writer, last.open.seq, last.open.about.title]).toEqual([null, 4, "Second"]);
    await f.feed.again("cs_1", last.writer, last.open);
    expect(f.said.map((s) => [s.what, (s.input as ThreadOpen).seq, (s.input as ThreadOpen).about.title])).toEqual([["open", 4, "Second"]]);
  });

  it("an `open` to a writer the row names is owed before it is sent, so a Computer reset before its answer still opens the turn; its arrival settles it", async () => {
    const w = world();
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, W);
    // Sent, not answered: a reset here leaves this row, and the outbox says it to the writer it names.
    expect(w.owed.map((o) => [o.writer, o.open.seq, o.open.surface.id])).toEqual([[W, 4, "sf_1"]]);
    expect(w.slots.size).toBe(1);
    // The Computer after the reset has nothing in memory but the row.
    const after = world({ row: JSON.stringify([slack]) });
    await after.feed.again("cs_1", W, w.owed[0]!.open);
    expect(after.said.map((s) => [s.writer, s.what, (s.input as ThreadOpen).seq])).toEqual([[W, "open", 4]]);
    // Without a reset its answer settles it.
    await w.settle();
    expect(w.slots.size).toBe(0);
    expect(w.owed.length).toBe(1);

    // A later turn's `open`, owed while this one is out, is not settled by this one's arrival.
    const two = world();
    two.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, W);
    two.feed.open("cs_1", { ...spec, title: "Second" } as CalvinSessionSpec, [slack], { epoch: 2, lastSeq: 9 }, W);
    expect(two.slots.get("cs_1:sf_1")?.about.title).toBe("Second");
    await two.settle();
    expect(two.slots.size).toBe(0);
    expect(two.said.map((s) => (s.input as ThreadOpen).about.title)).toEqual(["A thread", "Second"]);
  });

  it("a turn's late `open` does not settle a later turn's that says the same title, facts and place", async () => {
    const w = world({ fail: (input) => (input as ThreadOpen).dispatched === 2 });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 0 }, W);
    // The same title and facts, from the first one's place; its send fails, and the first one's arrives.
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 3 }, W);
    await w.settle();
    expect(w.said.map((s) => (s.input as ThreadOpen).dispatched)).toEqual([1]);
    expect(w.slots.get("cs_1:sf_1")).toEqual({ ...(w.said[0]!.input as ThreadOpen), dispatched: 2, head: 3 });
  });

  it("the outbox opens while the claim is still out: the claim's late answer opens nothing more, and a later turn's title stands", async () => {
    let answer!: (id: string) => void;
    const w = world({ bound: [new Promise<string | null>((resolve) => (answer = resolve)), W] });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    await w.feed.again("cs_1", null, w.owed[0]!.open);
    w.slots.clear(); // the outbox drops what it sent
    // The next turn finds the writer in the row.
    w.feed.open("cs_1", { ...spec, title: "Second" } as CalvinSessionSpec, [slack], { epoch: 2, lastSeq: 9 }, W);
    answer(W);
    await w.settle();
    expect(w.said.map((s) => [s.what, (s.input as ThreadOpen).seq, (s.input as ThreadOpen).about.title])).toEqual([
      ["open", 4, "A thread"],
      ["open", 9, "Second"],
    ]);
  });

  it("a turn dispatched while the outbox's `open` is out: the claim's late answer does not say the earlier turn's again", async () => {
    let answer!: (id: string) => void;
    let release!: () => void;
    const w = world({ bound: [new Promise<string | null>((resolve) => (answer = resolve)), W], gate: new Promise<void>((resolve) => (release = resolve)) });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    // The outbox asks, its claim answers and the row names the writer; its `open` is on its way.
    const again = w.feed.again("cs_1", null, w.owed[0]!.open);
    await new Promise((resolve) => setTimeout(resolve));
    expect(w.kept).toEqual([["cs_1", W]]);
    w.feed.open("cs_1", { ...spec, title: "Second" } as CalvinSessionSpec, [slack], { epoch: 2, lastSeq: 9 }, W);
    release();
    await again;
    answer(W);
    await w.settle();
    expect(w.said.map((s) => [s.what, (s.input as ThreadOpen).seq, (s.input as ThreadOpen).about.title])).toEqual([
      ["open", 4, "A thread"],
      ["open", 4, "Second"],
    ]);
  });

  it("the first `open` starts at the first turn nobody was shown: a later turn's names the owed one's place", async () => {
    // The session's first turn in the thread: its claim fails. The second turn's claim answers.
    const w = world({ bound: [new Error("not reached"), W] });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    await w.settle();
    w.feed.open("cs_1", { ...spec, title: "Second" } as CalvinSessionSpec, [slack], { epoch: 2, lastSeq: 9 }, null);
    await w.settle();
    expect(w.said.map((s) => [s.what, (s.input as ThreadOpen).seq, (s.input as ThreadOpen).about.title])).toEqual([["open", 4, "Second"]]);
    expect(w.slots.size, "the first turn's is owed no more: the writer began at its place").toBe(0);
    // The same for an `open` the writer did not take, and for one of another epoch nothing is carried.
    const f = world({ fail: ["open"] });
    f.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, W);
    await f.settle();
    f.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 9 }, W);
    await f.settle();
    expect(f.owed.map((o) => [o.open.seq, o.open.head]), "from the first one's place, with its own turn still named").toEqual([[4, 4], [4, 9]]);
    f.mend();
    f.feed.open("cs_1", spec, [slack], { epoch: 3, lastSeq: 2 }, W);
    await f.settle();
    expect(f.said.map((s) => [(s.input as ThreadOpen).epoch, (s.input as ThreadOpen).seq])).toEqual([[3, 2]]);
  });

  it("two dispatches while a claim is out share it: one `open` from the first's place, then the last `committed`", async () => {
    const w = world({ bound: W });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    w.feed.committed("cs_1", 2, 6);
    w.feed.open("cs_1", { ...spec, title: "Second" } as CalvinSessionSpec, [slack], { epoch: 2, lastSeq: 6 }, null);
    w.feed.committed("cs_1", 2, 8);
    await w.settle();
    expect(w.asked.length, "one claim is out per session").toBe(1);
    expect(w.said.map((s) => [s.what, (s.input as { seq?: number }).seq])).toEqual([
      ["open", 4],
      ["committed", 8],
    ]);
    expect((w.said[0]!.input as ThreadOpen).about.title).toBe("Second");
    // The claim is out no more: what follows is fed as it comes.
    w.feed.committed("cs_1", 2, 9);
    await w.settle();
    expect(w.said.at(-1)).toMatchObject({ what: "committed", input: { seq: 9 } });
  });

  it("live text heard while the claim is out is said after the `open`, in order and before `committed`: a block that began meanwhile is not blank", async () => {
    const delta = (offset: number, text: string) => ({ type: "message.delta", turnId: "tn_1", data: { blockId: "b1", text }, offset, afterSeq: 4 });
    const w = world({ bound: W });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    w.feed.deltas("cs_1", 2, [delta(0, "Hel")] as never);
    w.feed.deltas("cs_1", 2, [delta(3, "lo")] as never);
    w.feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.said.map((s) => [s.what, (s.input as { deltas?: { offset: number }[] }).deltas?.map((d) => d.offset)])).toEqual([
      ["open", undefined],
      ["deltas", [0]],
      ["deltas", [3]],
      ["committed", undefined],
    ]);
    // What comes after goes as it comes.
    w.feed.deltas("cs_1", 2, [delta(5, "!")] as never);
    await w.settle();
    expect(w.said.at(-1)).toMatchObject({ what: "deltas", input: { deltas: [{ offset: 5 }] } });

    // A claim that threw: kept until the owed one answers, with what came between. The row names the writer then.
    const f = world({ bound: [new Error("not reached"), W], row: JSON.stringify([slack]) });
    f.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    f.feed.deltas("cs_1", 2, [delta(0, "Hel")] as never);
    await f.settle();
    f.feed.deltas("cs_1", 2, [delta(3, "lo")] as never);
    f.feed.committed("cs_1", 2, 5);
    expect(f.said).toEqual([]);
    await f.feed.again("cs_1", null, f.owed[0]!.open);
    await f.settle();
    expect(f.said.map((s) => [s.what, (s.input as { deltas?: { offset: number }[] }).deltas?.map((d) => d.offset)])).toEqual([
      ["open", undefined],
      ["deltas", [0]],
      ["deltas", [3]],
      ["committed", undefined],
    ]);

    // Bounded: the last of them are kept, as the writer keeps what is ahead of the log.
    const many = world({ bound: W });
    many.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    for (let n = 0; n < LIVE_MOST + 50; n++) many.feed.deltas("cs_1", 2, [delta(n, "x")] as never);
    await many.settle();
    const offsets = many.said.filter((s) => s.what === "deltas").map((s) => (s.input as { deltas: { offset: number }[] }).deltas[0]!.offset);
    expect([offsets.length, offsets[0], offsets.at(-1)]).toEqual([LIVE_MOST, 50, LIVE_MOST + 49]);

    // By deltas, not by batches: one batch that alone is over the bound loses its oldest.
    const one = world({ bound: W });
    one.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    one.feed.deltas("cs_1", 2, Array.from({ length: LIVE_MOST + 1 }, (_, n) => delta(n, "x")) as never);
    one.feed.deltas("cs_1", 2, [delta(LIVE_MOST + 1, "x"), delta(LIVE_MOST + 2, "x")] as never);
    await one.settle();
    const kept = one.said.filter((s) => s.what === "deltas").flatMap((s) => (s.input as { deltas: { offset: number }[] }).deltas.map((d) => d.offset));
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([LIVE_MOST, 3, LIVE_MOST + 2]);

    // A claim that failed, over two turns: the first turn's text is in the log and is not said; the second's is, whole.
    const two = world({ bound: [new Error("not reached"), new Error("nor at the next dispatch"), W], row: JSON.stringify([slack]) });
    two.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
    for (let n = 0; n < LIVE_MOST; n++) two.feed.deltas("cs_1", 2, [delta(n, "x")] as never);
    await two.settle();
    two.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 9 }, null);
    await two.settle();
    two.feed.deltas("cs_1", 2, [{ ...delta(0, "Sec"), turnId: "tn_2" }, { ...delta(3, "ond"), turnId: "tn_2" }] as never);
    await two.feed.again("cs_1", null, two.owed.at(-1)!.open);
    await two.settle();
    expect(two.said.filter((s) => s.what === "deltas").map((s) => (s.input as { deltas: { turnId: string; offset: number }[] }).deltas.map((d) => [d.turnId, d.offset]))).toEqual([
      [
        ["tn_2", 0],
        ["tn_2", 3],
      ],
    ]);
  });

  it("kept live text is not dropped by an empty batch, nor by a delta that is not the turn's text", async () => {
    const delta = (offset: number, text: string) => ({ type: "message.delta", turnId: "tn_1", data: { blockId: "b1", text }, offset, afterSeq: 4 });
    for (const between of [[], [{ type: "subagent.progress", turnId: "tn_sub", data: { text: "reading" } }], [{ type: "tool.preparing", turnId: null, data: { name: "Bash" } }]]) {
      const w = world({ bound: W });
      w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
      w.feed.deltas("cs_1", 2, [delta(0, "Hel")] as never);
      w.feed.deltas("cs_1", 2, between as never);
      w.feed.deltas("cs_1", 2, [delta(3, "lo")] as never);
      await w.settle();
      const text = w.said.filter((s) => s.what === "deltas").flatMap((s) => (s.input as { deltas: { type: string; offset?: number }[] }).deltas.filter((d) => d.type === "message.delta").map((d) => d.offset));
      expect(text, JSON.stringify(between)).toEqual([0, 3]);
    }
  });

  it("a thread another session holds leaves the runner holding it: nothing is fed, and nothing is owed", async () => {
    for (const bound of [null]) {
      const w = world({ bound });
      w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 }, null);
      w.feed.events("cs_1", 2, [event]);
      w.feed.committed("cs_1", 2, 5);
      await w.settle();
      expect(w.said).toEqual([]);
      expect(w.kept).toEqual([]);
      expect(w.slots.size, "what the dispatch owed is settled by the answer").toBe(0);
      expect(w.made()).toBe(0);
    }
    // The same for an object that woke: a row with no writer names none.
    const woke = world({ row: JSON.stringify([slack]), writer: null });
    woke.feed.committed("cs_1", 2, 5);
    await woke.settle();
    expect(woke.said).toEqual([]);
  });

  it("a row whose surfaces do not parse names no thread", () => {
    expect(slackThreads(undefined, own)).toEqual([]);
    const w = world({ row: "{" });
    w.feed.committed("cs_1", 2, 5);
    expect(w.said).toEqual([]);
  });
});

/** A published bot's conversation in a direct message: its runner's spec names no thread, and no surface is Slack's. */
describe("the feed of a published bot's conversation", () => {
  const place = { id: "sf_dm", thread: { team: "T1", channel: "D1", ts: null, bot: "cs_bot" } };
  const runs = { key: "api:cs_1", sessionId: "cs_1", kind: "api", title: "A question", mode: "default", model: "claude-opus-5-6", owner: { slackUserId: "U-owner" } } as unknown as CalvinSessionSpec;
  const turn = (w: ReturnType<typeof world>, id: string, asked: { root?: string; person?: string } | undefined, writer: string | null = W, lastSeq = 7) => w.feed.open("cs_1", runs, [web], { epoch: 2, lastSeq }, writer, id, { place, ...(asked ? { asked } : {}) });
  const opens = (w: ReturnType<typeof world>) => w.said.filter((s) => s.what === "open").map((s) => s.input as ThreadOpen);
  const asked = (w: ReturnType<typeof world>) => opens(w).map((o) => o.asked!.map((a) => [a.turn, a.dispatched, a.root]));

  it("opens the bot's place with what the turn answers and who asked, and not the bot's owner", async () => {
    const w = world();
    turn(w, "tn_a", { root: "10.1", person: "U-ann" });
    turn(w, "tn_b", undefined);
    await w.settle();
    expect(opens(w).map((o) => [o.surface, o.turnId, o.about!.starter])).toEqual([[place, "tn_a", "U-ann"], [place, "tn_b", ""]]);
    expect(opens(w)[0]!.asked).toEqual([{ turn: "tn_a", dispatched: 1, root: "10.1", person: "U-ann" }]);
    expect(opens(w)[1]!.asked!.at(-1), "a turn nobody wrote in Slack is answered at the top level").toEqual({ turn: "tn_b", dispatched: 2 });
    expect([...w.slots.keys()]).toEqual([]);
  });

  it("feeds what its host says after a wake, from the row", async () => {
    const w = world();
    const feed = new ThreadFeed({ ...(w.feed as unknown as { deps: ConstructorParameters<typeof ThreadFeed>[0] }).deps, row: () => ({ surfaces: JSON.stringify([web]), own: undefined, place, writer: W }) });
    feed.events("cs_1", 2, [event]);
    feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.said.map((s) => s.what)).toEqual(["events", "committed"]);
  });

  it("claims with the bot's place, and the turns dispatched meanwhile are all told, in the order of their dispatches", async () => {
    let answer!: (id: string) => void;
    const w = world({ bound: [new Promise<string>((r) => (answer = r))] });
    turn(w, "tn_a", { root: "10.1" }, null);
    turn(w, "tn_b", { root: "20.2" }, null, 9);
    turn(w, "tn_c", undefined, null, 9);
    answer(W);
    await w.settle();
    expect(w.asked).toEqual([[place.thread, "cs_1"]]);
    expect(asked(w)).toEqual([[["tn_a", 1, "10.1"], ["tn_b", 2, "20.2"], ["tn_c", 3, undefined]]]);
    expect(opens(w)[0]).toMatchObject({ turnId: "tn_c", dispatched: 3, seq: 7, head: 9 });
  });

  it("a later turn's `open` that arrives first tells of the one still on its way", async () => {
    let failed = false;
    const w = world({ fail: (input) => (input as ThreadOpen).turnId === "tn_a" && !failed && (failed = true) });
    turn(w, "tn_a", { root: "10.1" });
    turn(w, "tn_b", { root: "20.2" });
    await w.settle();
    expect(asked(w)).toEqual([[["tn_a", 1, "10.1"], ["tn_b", 2, "20.2"]]]);
    expect(w.slots.size).toBe(0);
    // The next one has nothing owed to tell of.
    turn(w, "tn_c", { root: "30.3" });
    await w.settle();
    expect(asked(w)[1]).toEqual([["tn_c", 3, "30.3"]]);
  });

  it("keeps the turns of an `open` owed from another epoch, where its place is not kept", async () => {
    const w = world({ fail: true });
    turn(w, "tn_a", { root: "10.1" });
    await w.settle();
    w.mend();
    w.feed.open("cs_1", runs, [web], { epoch: 3, lastSeq: 1 }, W, "tn_b", { place, asked: { root: "20.2" } });
    await w.settle();
    expect(asked(w)).toEqual([[["tn_a", 1, "10.1"], ["tn_b", 2, "20.2"]]]);
    expect(opens(w)[0]).toMatchObject({ epoch: 3, seq: 1 });
  });

  it("a turn dispatched again is told as it was first, and an unreached writer is owed no more than the last of them", async () => {
    const w = world({ fail: true });
    turn(w, "tn_0", { root: "1.0" });
    turn(w, "tn_0", { root: "9.9" });
    await w.settle();
    expect(w.slots.get("cs_1:sf_dm")!.asked).toEqual([{ turn: "tn_0", dispatched: 1, root: "1.0" }]);
    for (let n = 1; n <= ASKED_MOST; n++) turn(w, `tn_${n}`, { root: `${n}.0` });
    await w.settle();
    const kept = w.slots.get("cs_1:sf_dm")!.asked!;
    expect([kept.length, kept[0]!.turn, kept.at(-1)!.turn]).toEqual([ASKED_MOST, "tn_1", `tn_${ASKED_MOST}`]);
  });
});
