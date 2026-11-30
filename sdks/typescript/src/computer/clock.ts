// Live's clock against this one (design 022, 8.2), for the hot-path meter: pings on the open socket, a
// round of CLOCK_PINGS one after another, the sample with the shortest round trip wins, and a round is
// taken again every CLOCK_EVERY_MS. A sample slower than CLOCK_MAX_RTT_MS is dropped. The connect is
// never a sample, and neither is a `ready`: a shared socket (the Mac app's) answers a window's `hello`
// with another's.
//
// Pongs carry no id, so one ping is out at a time and a pong with none out is ignored.

import type { Ctx } from "./ctx.js";
import type { ServerFrame } from "./socket-frames.js";

export const CLOCK_PINGS = 3;
export const CLOCK_EVERY_MS = 3 * 60_000;
export const CLOCK_MAX_RTT_MS = 300;

export interface ClockSample {
  /** Live's time minus this clock's, ms. */
  offset: number;
  /** The round trip it was measured over, ms. */
  rtt: number;
}

export function createClock(ctx: Ctx) {
  let clock: ClockSample | null = null;
  let best: ClockSample | null = null;
  let left = 0;
  let sentAt: number | null = null;
  let cancel = () => {};

  function ping(): void {
    sentAt = ctx.now();
    ctx.send({ t: "ping", clock: true }); // a bare ping is answered at the edge, without Live's time
  }

  // The next round is set when one starts, so a pong that never comes stalls nothing.
  function round(): void {
    cancel();
    cancel = ctx.timer(round, CLOCK_EVERY_MS);
    best = null;
    left = CLOCK_PINGS;
    ping();
  }

  return {
    /** The socket is ready: a round now. */
    connected: round,
    /** The socket closed: what was out will not come back. */
    closed(): void {
      cancel();
      sentAt = null;
    },
    pong(f: ServerFrame & { t: "pong" }): void {
      if (sentAt === null) return;
      const back = ctx.now();
      const rtt = back - sentAt;
      if (typeof f.now === "number" && rtt <= CLOCK_MAX_RTT_MS && (!best || rtt < best.rtt)) best = { offset: f.now - (sentAt + back) / 2, rtt };
      sentAt = null;
      if (--left > 0) return ping();
      if (best) clock = best;
    },
    get: (): ClockSample | null => clock,
  };
}
