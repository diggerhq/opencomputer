// The live text of a Slack turn, from the machine's own sender to the thread's writer (design 029, S4).
//
// The host sends a session's deltas only while someone watches it (computer/src/host/delta-link.ts), and the thread
// feed's own tests hand it its deltas, so they pass whether or not anyone asked the host. Found on the stand-in rig:
// the platform's writer got no live text at all, because only a browser watched. Here the host's real sender and the
// Computer's real feed are joined as the gateway link joins them, and no browser is there.

import { describe, expect, it } from "vitest";
import { ThreadFeed } from "../src/actors/computer/thread-feed.js";
import type { CalvinApiSurface } from "../src/host-protocol/frames.js";
import type { CalvinSessionSpec } from "../src/host-protocol/session.js";
import type { ThreadOpen } from "../src/actors/thread-writer/contract.js";

const S = "cs_1";
const W = "w".repeat(64);
const thread = { team: "T1", channel: "C1", ts: "1700000000.000100" };
const slack: CalvinApiSurface = { id: "sf_1", kind: "slack", link: { slack: thread, client: null }, since: "2026-12-28T00:00:00Z" };
const spec = { channel: "C1", threadTs: thread.ts, teamId: "T1", key: "T1:C1:1700000000.000100", sessionId: S, kind: "thread", title: "A thread", mode: "default", model: "claude-opus-5-6", owner: { slackUserId: "U1" } } as unknown as CalvinSessionSpec;
const text = (t: string) => ({ type: "message.delta", sessionId: S, turnId: "tn_1", data: { blockId: "b1", text: t } });

// The host's sender is the machine's code, and is loaded as it runs there: named by a path the compiler does not
// follow, since this package is not compiled with the machine's settings. What is used of it is said here.
interface Link {
  watch(sessionId: string, until: number): void;
  attach(sessionId: string, writer: { epoch: number; lastSeq: number }): void;
  delta(sessionId: string, delta: unknown, afterSeq: number): void;
}
type Frame = { sessionId: string; epoch: number; deltas: unknown[] };
const host = new URL("../../../computer/src/host/delta-link.ts", import.meta.url).href;
const { deltaLink } = (await import(/* @vite-ignore */ host)) as { deltaLink(deps: { send(frame: Frame): boolean; buffered(): number; holdBytes: number; now(): number }): Link };

function machine() {
  const clock = { now: 1_000_000 };
  const said: [string, unknown][] = [];
  const waited: Promise<unknown>[] = [];
  const slots = new Map<string, ThreadOpen>();
  const say = (what: string) => async (input: unknown) => void said.push([what, input]);
  // The host's sender; what it sends arrives at the Computer, which hands it to the feed (session-drain.ts, `delta`).
  const link = deltaLink({ send: (frame) => (feed.deltas(frame.sessionId, frame.epoch, frame.deltas as never), true), buffered: () => 0, holdBytes: 1 << 20, now: () => clock.now });
  const feed: ThreadFeed = new ThreadFeed({
    organizationId: () => "org_1",
    machine: () => "m_1",
    writer: () => ({ open: say("open"), events: say("events"), deltas: say("deltas"), committed: say("committed") }),
    row: () => undefined,
    bound: async () => W,
    dispatched: () => 1,
    keep: () => undefined,
    owe: (session, _writer, open) => void slots.set(`${session}:${open.surface.id}`, open),
    settled: (session, surface) => void slots.delete(`${session}:${surface}`),
    owed: (session, surface) => slots.get(`${session}:${surface}`),
    waitUntil: (promise) => void waited.push(promise),
    now: () => clock.now,
    // The Computer relays the feed's watch to the host as a `watch` frame (session-drain.ts, `watching`).
    watch: (session, until) => link.watch(session, until),
  });
  const settle = async () => {
    for (let n = 0; n < waited.length; n++) await waited[n];
  };
  return { clock, link, feed, said, settle };
}

describe("a Slack turn's live text, from the host's sender to the thread's writer", () => {
  it("reaches the writer with no browser watching, for as long as the turn runs", async () => {
    const m = machine();
    m.feed.open(S, spec, [slack], { epoch: 2, lastSeq: 7 }, W);
    m.link.attach(S, { epoch: 2, lastSeq: 7 });
    m.link.delta(S, text("Hello"), 8);
    // A turn that is silent for an hour (a long tool), then writes again.
    m.clock.now += 3_600_000;
    m.link.delta(S, text(", world"), 8);
    await m.settle();
    const live = m.said.filter(([what]) => what === "deltas").flatMap(([, input]) => (input as { deltas: { data: { text: string }; offset: number }[] }).deltas);
    expect(live.map((d) => [d.offset, d.data.text])).toEqual([
      [0, "Hello"],
      [5, ", world"],
    ]);
    expect(m.said[0]![0], "after its `open`").toBe("open");
  });

  it("a session with no Slack thread is not watched: its text stays on the machine", async () => {
    const m = machine();
    m.feed.open(S, { ...spec, kind: "dm" } as never, [slack], { epoch: 2, lastSeq: 7 }, null);
    m.link.attach(S, { epoch: 2, lastSeq: 7 });
    m.link.delta(S, text("Hello"), 8);
    await m.settle();
    expect(m.said).toEqual([]);
  });
});
