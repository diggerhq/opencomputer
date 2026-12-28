// What the Computer tells a session's thread writers (src/actors/computer/thread-feed.ts): each of its Slack threads,
// with what the writer's fold needs, and never in the way of the frame that caused it.

import { describe, expect, it } from "vitest";
import { OPEN_AGAIN_MS, ThreadFeed, slackThreads } from "../src/actors/computer/thread-feed.js";
import type { CalvinApiSurface } from "../src/host-protocol/frames.js";
import type { CalvinSessionSpec } from "../src/host-protocol/session.js";
import type { SlackThread } from "../src/actors/thread-writer/contract.js";

const thread: SlackThread = { team: "T1", channel: "C1", ts: "1700000000.000100" };
const slack: CalvinApiSurface = { id: "sf_1", kind: "slack", link: { slack: thread, client: null }, since: "2026-12-28T00:00:00Z" };
const web: CalvinApiSurface = { id: "sf_2", kind: "web", link: { slack: null, client: "app" }, since: "2026-12-28T00:00:00Z" };
const child: CalvinApiSurface = { id: "sf_3", kind: "slack", link: { slack: { team: "T1", channel: "C1", ts: "1700000009.000900" }, client: null }, since: "2026-12-28T00:00:00Z" };
const own = { team: "T1", channel: "C1", ts: thread.ts };
const spec = { channel: "C1", threadTs: thread.ts, teamId: "T1", key: "T1:C1:1700000000.000100", sessionId: "cs_1", kind: "thread", title: "A thread", mode: "default", model: "claude-opus-5-6", owner: { slackUserId: "U1" } } as unknown as CalvinSessionSpec;

function world(o: { row?: string | null; own?: typeof own | null; fail?: boolean | number } = {}) {
  const said: { thread: SlackThread; what: string; input: unknown }[] = [];
  const waited: Promise<unknown>[] = [];
  let reads = 0;
  let made = 0;
  const say = (thread: SlackThread, what: string) => async (input: unknown) => {
    if (o.fail === true || (typeof o.fail === "number" && o.fail-- > 0)) throw new Error("the writer is not reached");
    said.push({ thread, what, input });
  };
  const feed = new ThreadFeed({
    organizationId: () => "org_1",
    writer: (thread) => (made++, { open: say(thread, "open"), events: say(thread, "events"), deltas: say(thread, "deltas"), committed: say(thread, "committed") }),
    row: () => (reads++, o.row === undefined ? undefined : { surfaces: o.row, own: o.own === null ? undefined : (o.own ?? own) }),
    waitUntil: (promise) => void waited.push(promise),
    sleep: async () => {},
  });
  const settle = async (): Promise<unknown[]> => {
    for (let n = -1; n !== waited.length; ) await Promise.all(waited.slice(0, (n = waited.length)));
    return waited;
  };
  return { feed, said, settle, reads: () => reads, made: () => made };
}

const event = { id: "ev_1", seq: 5, createdAt: "2026-12-28T00:00:00Z", sessionId: "cs_1", turnId: "tn_1", type: "message.completed", actor: null, data: { blockId: "b1", text: "hello" } };

describe("the Computer's thread feed", () => {
  it("tells the session's Slack thread of a turn before it goes to the host, with what its fold needs to know", async () => {
    const w = world();
    w.feed.open("cs_1", spec, [web, slack], { epoch: 2, lastSeq: 7 });
    await w.settle();
    expect(w.said).toEqual([
      {
        thread,
        what: "open",
        input: {
          org: "org_1",
          session: "cs_1",
          surface: { id: "sf_1", thread },
          epoch: 2,
          seq: 7,
          about: { facts: { key: spec.key, mode: "default", model: "claude-opus-5-6" }, title: "A thread", starter: "U1" },
        },
      },
    ]);
  });

  it("passes events, the log's acknowledgement and live text on, a delta with its `afterSeq`", async () => {
    const w = world();
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 });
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
    expect(w.made(), "one stub for the thread, so its calls arrive in the order they were said").toBe(1);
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
    expect(w.said).toEqual([{ thread, what: "committed", input: { session: "cs_1", epoch: 2, seq: 5 } }]);
  });

  it("only the session's own thread is told: not another thread among its surfaces, and none for a session with no thread of its own", async () => {
    const w = world();
    w.feed.open("cs_1", spec, [child, slack], { epoch: 2, lastSeq: 4 });
    w.feed.open("cs_3", { ...spec, kind: "api", channel: undefined, threadTs: undefined, sessionId: "cs_3" } as unknown as CalvinSessionSpec, [child], { epoch: 1, lastSeq: 0 });
    w.feed.events("cs_3", 1, [event]);
    await w.settle();
    expect(w.said.map((s) => [s.what, s.thread])).toEqual([["open", thread]]);
    // The same from the row, for an object that woke.
    const woke = world({ row: JSON.stringify([child, slack]) });
    woke.feed.committed("cs_1", 2, 5);
    const announced = world({ row: JSON.stringify([child]), own: null });
    announced.feed.committed("cs_3", 1, 5);
    await Promise.all([woke.settle(), announced.settle()]);
    expect(woke.said.map((s) => s.thread)).toEqual([thread]);
    expect(announced.said).toEqual([]);
  });

  it("a writer that is not reached holds nothing up and throws nothing", async () => {
    const w = world({ fail: true });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 });
    w.feed.events("cs_1", 2, [event]);
    await expect(w.settle()).resolves.toBeDefined();
    // The open and the events left on one stub; each open said again made another, as the one before it failed.
    const made = w.made();
    expect(made).toBe(1 + OPEN_AGAIN_MS.length);
    w.feed.committed("cs_1", 2, 5);
    await w.settle();
    expect(w.made(), "a stub whose call failed is not used again").toBe(made + 1);
  });

  it("an open that failed is said again: a writer that was never told of the session would drop its whole turn", async () => {
    const w = world({ fail: 1 });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 });
    await w.settle();
    expect(w.said.map((s) => s.what)).toEqual(["open"]);
  });

  it("an open is not said again once a later one was said to the thread: it would bind the thread back", async () => {
    const w = world({ fail: 1 });
    w.feed.open("cs_1", spec, [slack], { epoch: 2, lastSeq: 4 });
    w.feed.open("cs_9", spec, [slack], { epoch: 1, lastSeq: 0 });
    await w.settle();
    expect(w.said.map((s) => (s.input as { session: string }).session)).toEqual(["cs_9"]);
  });

  it("a row whose surfaces do not parse names no thread", () => {
    expect(slackThreads(undefined, own)).toEqual([]);
    const w = world({ row: "{" });
    w.feed.committed("cs_1", 2, 5);
    expect(w.said).toEqual([]);
  });
});
