// Background disk work yields to thread starts (2026-12-24).
//
// A start runs `mkdir`, `podman ps` and a container create within bounds of
// seconds (sandbox/workspace.ts, start.ts). Housekeeping (the periodic fetch
// of every clone, housekeep.ts) and the idle prunes (sandbox/artifacts.ts,
// prune.ts: container removals, `rm -rf` of build directories) hold Podman's
// lock and the disk for seconds each. On a busy host the two met and starts
// ran out of time three tries in a row; a host restart (every deploy) did it
// for sure, since housekeeping's first pass runs as the host starts, just as
// the sessions it stopped cold-start.
//
// - `during` marks a start in flight; `quiet` waits, before each unit of
//   background work, until none is and none ended in the last `settleMs`.
//   Work already running is not interrupted: the gate is between units.
// - `quiet` waits `maxWaitMs` at most, so a host that is always starting
//   still fetches and prunes.
// - Only background work waits. Nothing a start itself awaits may call
//   `quiet` (a start would wait on itself until `maxWaitMs`).

export interface StartGateOptions {
  settleMs?: number;
  maxWaitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const START_SETTLE_MS = 3_000;
export const QUIET_MAX_WAIT_MS = 5 * 60_000;

export function startGate(o: StartGateOptions = {}) {
  const settleMs = o.settleMs ?? START_SETTLE_MS;
  const maxWaitMs = o.maxWaitMs ?? QUIET_MAX_WAIT_MS;
  const pollMs = o.pollMs ?? 500;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  let inFlight = 0;
  let lastEnd = Number.NEGATIVE_INFINITY;
  const busy = () => inFlight > 0 || now() - lastEnd < settleMs;
  return {
    /** Run a start, marked in flight until it settles either way. */
    async during<T>(start: () => Promise<T>): Promise<T> {
      inFlight++;
      try {
        return await start();
      } finally {
        inFlight--;
        lastEnd = now();
      }
    },
    /** Resolves once no start is in flight or settling, or after `maxWaitMs`; true when it waited. */
    async quiet(): Promise<boolean> {
      const t0 = now();
      let waited = false;
      while (busy() && now() - t0 < maxWaitMs) {
        waited = true;
        await sleep(pollMs);
      }
      return waited;
    },
    get inFlight() {
      return inFlight;
    },
  };
}

export type StartGate = ReturnType<typeof startGate>;

/** The host's one gate: starts mark it (sandbox/start.ts), housekeeping and the prunes wait on it. */
export const starts = startGate();
