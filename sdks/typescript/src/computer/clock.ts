// Live's clock against this one (design 022, 8.2), for the hot-path meter: pings on the open socket, a
// round of CLOCK_PINGS one after another, the sample with the shortest round trip wins, and a round is
// taken again every CLOCK_EVERY_MS while the page is shown (a round due while it is hidden is taken when it
// shows, so a hidden tab never wakes Live). A sample slower than CLOCK_MAX_RTT_MS is dropped. The connect is
// never a sample, and neither is a `ready`: a shared socket (the Mac app's) answers a window's `hello`
// with another's.
//
// One ping is out at a time, with a random id that Live's pong echoes. A pong that is not the answer to the
// ping out (another window's on a shared socket, or one from before a reconnect) is ignored.

import type { Signal } from "./client-interface.js";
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

export function createClock(ctx: Ctx, visible?: Signal<boolean>) {
  let clock: ClockSample | null = null;
  let best: ClockSample | null = null;
  let left = 0;
  let sentAt: number | null = null;
  let out = 0;
  let cancel = () => {};
  let open = false;
  let owed = false;
  const unsubscribe = visible?.subscribe((v) => v && open && owed && round()) ?? (() => {});

  function ping(): void {
    sentAt = ctx.now();
    out = 1 + Math.floor(ctx.random() * 2 ** 31);
    ctx.send({ t: "ping", clock: out }); // a bare ping is answered at the edge, without Live's time
  }

  // The next round is set when one starts, so a pong that never comes stalls nothing.
  function round(): void {
    cancel();
    owed = visible?.get() === false;
    if (owed) return;
    cancel = ctx.timer(round, CLOCK_EVERY_MS);
    best = null;
    left = CLOCK_PINGS;
    ping();
  }

  function closed(): void {
    cancel();
    open = owed = false;
    sentAt = null;
  }

  return {
    /** The socket is ready: a round now. */
    connected(): void {
      open = true;
      round();
    },
    /** The socket closed: what was out will not come back. */
    closed,
    /** The client closed. */
    stop(): void {
      closed();
      unsubscribe();
    },
    pong(f: ServerFrame & { t: "pong" }): void {
      if (sentAt === null || f.clock !== out) return;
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
