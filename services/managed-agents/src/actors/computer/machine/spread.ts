// Which of an organization's machines a thread's runner starts on (work 224, design 036 "Placement").
// Pure: the Computer gives what it knows now (who is awake, how busy, each machine's kind) and
// records the answer as the session's `host_machine`.
//
// - A runner that is up stays where it is: a thread moves only between runners, never mid-run.
// - New work goes to the least-loaded awake machine: the first and the always-on ones before any burst one,
//   which takes work only when those are full. Ties go to the lower machine number.
// - Full is THREADS_PER_MACHINE busy threads (start at 6 per 16 cores; every machine is the same size).
//   Idle threads are not counted: they never keep a burst machine awake.
// - Nothing awake has room: `wake` names the next sleeping burst machine (step 4 wakes it), and the thread
//   goes meanwhile to the least-loaded awake machine, so it never waits on a wake the cap may refuse.

/** Busy threads a machine takes before it counts as full (design 036: 6 per 16 cores; D16as_v7 has 16). */
export const THREADS_PER_MACHINE = 6;

export interface MachineNow {
  /** null: the organization's first machine; else its `mc_` id. */
  id: string | null;
  n: number;
  kind: "main" | "alwaysOn" | "burst" | "unused";
  /** Its host is connected and welcomed. */
  awake: boolean;
  /** Its threads in `starting` or `busy`. */
  busy: number;
}

export interface Spread {
  /** Where the runner starts; undefined: no machine is awake (the first machine's wake, as before). */
  machine: string | null | undefined;
  /** A sleeping burst machine to wake, because every awake one is full. */
  wake?: string;
}

const steady = (m: MachineNow) => m.kind === "main" || m.kind === "alwaysOn";
const byLoad = (a: MachineNow, b: MachineNow) => a.busy - b.busy || a.n - b.n;

/**
 * Where a thread's runner goes. `current`: the machine its runner is up on now, if it is; undefined when it
 * has none up (a new thread, or one whose runner ended).
 */
export function spread(machines: MachineNow[], current?: string | null): Spread {
  if (current !== undefined && machines.some((m) => m.id === current && m.awake)) return { machine: current };
  const awake = machines.filter((m) => m.awake && m.kind !== "unused");
  // Nothing up: the first machine wakes as it always has; a burst machine wakes only for work the awake ones cannot take.
  if (awake.length === 0) return { machine: undefined };
  const room = (m: MachineNow) => m.busy < THREADS_PER_MACHINE;
  const first = awake.filter((m) => steady(m) && room(m)).sort(byLoad)[0] ?? awake.filter((m) => !steady(m) && room(m)).sort(byLoad)[0];
  if (first) return { machine: first.id };
  const sleeping = machines.filter((m) => m.kind === "burst" && !m.awake).sort((a, b) => a.n - b.n)[0];
  const fallback = awake.sort(byLoad)[0];
  return { machine: fallback?.id, ...(sleeping?.id ? { wake: sleeping.id } : {}) };
}
