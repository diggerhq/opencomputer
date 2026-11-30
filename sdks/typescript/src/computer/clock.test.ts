import { describe, expect, it } from "vitest";
import { CLOCK_EVERY_MS, CLOCK_PINGS } from "./clock.js";
import { createClient } from "./client.js";
import type { Channel } from "./client-interface.js";
import { memoryStorage } from "./memory-storage.js";
import type { ClientFrame, ServerFrame } from "./socket-frames.js";

// The client's clock (design 022, 8.2) against a scripted socket: this page's clock is `t.now`, Live's runs
// 1000 ms ahead, and each pong's `now` is set by the test.
function setup() {
  const t = { now: 0 };
  const timers: { at: number; fn: () => void }[] = [];
  const sockets: { sent: ClientFrame[]; frame: (f: ServerFrame) => void; state: (s: "open" | "closed") => void }[] = [];
  const client = createClient({
    principal: { org: "org_1", subject: "usr_1" },
    fetch: async () => new Response("{}"),
    storage: memoryStorage(),
    now: () => t.now,
    setTimeout: (fn, ms) => {
      const h = { at: t.now + ms, fn };
      timers.push(h);
      return h;
    },
    clearTimeout: (h) => void timers.splice(timers.indexOf(h as never) >>> 0, 1),
    connect(): Channel {
      const s = { sent: [] as ClientFrame[], frame: (_f: ServerFrame) => {}, state: (_s: "open" | "closed") => {} };
      sockets.push(s);
      return { send: (f) => void s.sent.push(f), onFrame: (cb) => void (s.frame = cb), onState: (cb) => void (s.state = cb), close: () => s.state("closed") };
    },
  });
  const socket = () => sockets.at(-1)!;
  // Only `clock` pings: a bare one is answered at the edge, without Live's time.
  const pings = () => socket().sent.filter((f) => f.t === "ping" && f.clock === true).length;
  const ready = (now?: number) =>
    socket().frame({ t: "ready", connectionId: "c1", protocol: 1, org: "org_1", subject: "usr_1", expiresAt: "", limits: {}, ...(now !== undefined ? { now } : {}) } as ServerFrame);
  /** Answer the ping out: it reached Live `go` ms after it left, and came back `back` ms after that. */
  const pong = (go: number, back: number) => {
    t.now += go;
    const now = t.now + 1000;
    t.now += back;
    socket().frame({ t: "pong", now });
  };
  const advance = (ms: number) => {
    t.now += ms;
    for (const h of timers.splice(0).sort((a, b) => a.at - b.at)) h.at <= t.now ? h.fn() : timers.push(h);
  };
  return { client, t, ready, pong, pings, advance, sockets };
}

describe("clock()", () => {
  it("is taken from pings on the open socket, never from ready, and keeps the round's shortest round trip", async () => {
    const s = setup();
    await s.client.ready;
    s.t.now = 50;
    s.ready(999_999); // a ready that says a time (a shared socket's, stale): not a sample
    expect(s.client.clock()).toBeNull();
    expect(s.pings()).toBe(1);
    s.pong(60, 20); // rtt 80, Live 40 ms later than the midpoint guess: offset off by 20
    s.pong(10, 10); // rtt 20, symmetric: exact
    expect(s.client.clock()).toBeNull(); // the round is not over
    s.pong(30, 70);
    expect(s.pings()).toBe(CLOCK_PINGS);
    expect(s.client.clock()).toEqual({ offset: 1000, rtt: 20 });
  });

  it("drops a sample slower than a few hundred ms, and keeps the last clock when a round has none", async () => {
    const s = setup();
    await s.client.ready;
    s.ready();
    for (let i = 0; i < CLOCK_PINGS; i++) s.pong(400, 400);
    expect(s.client.clock()).toBeNull();
    s.advance(CLOCK_EVERY_MS);
    s.pong(5, 5), s.pong(5, 5), s.pong(5, 5);
    expect(s.client.clock()).toEqual({ offset: 1000, rtt: 10 });
    s.advance(CLOCK_EVERY_MS);
    for (let i = 0; i < CLOCK_PINGS; i++) s.pong(400, 400);
    expect(s.client.clock()).toEqual({ offset: 1000, rtt: 10 });
  });

  it("takes a round again every few minutes, even after a pong that never came", async () => {
    const s = setup();
    await s.client.ready;
    s.ready();
    expect(s.pings()).toBe(1); // never answered
    s.advance(CLOCK_EVERY_MS);
    expect(s.pings()).toBe(2);
    s.pong(5, 5), s.pong(8, 8), s.pong(8, 8);
    expect(s.client.clock()).toEqual({ offset: 1000, rtt: 10 });
  });

  it("ignores a pong it did not ask for", async () => {
    const s = setup();
    await s.client.ready;
    s.ready();
    s.pong(5, 5), s.pong(5, 5), s.pong(5, 5);
    s.pong(0, 0); // none out
    expect(s.client.clock()).toEqual({ offset: 1000, rtt: 10 });
  });
});
