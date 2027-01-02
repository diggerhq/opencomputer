// A burst machine's awake minutes (work 224 step 6): billed per machine-minute while awake, waking included, from
// prepaid credits up to the organization's cap (api-edge machine_usage.ts). The machine's own Computer counts them:
// it alone knows when its VM was asked for and when it was gone.
//
// Invariants:
// - An awake period runs from the wake call (`wakeMachine`) to the VM gone (parked, failed, deleted): waking and
//   parking count as awake.
// - Reported in whole minutes as they pass (rounded down while awake) and the last part rounded up once asleep;
//   every wake is at least one minute.
// - Each report names its minutes of the period (`fromMinute`..`toMinute`), so a retry is billed once.
// - Always-on machines are billed flat monthly (step 5) and never counted here.

import type { ComputerState } from "./lifecycle.js";

/** How often an awake burst machine reports its minutes. */
export const MACHINE_MINUTES_EVERY_MS = 5 * 60_000;

export interface AwakePeriod {
  wokeAt: number;
  /** Whole minutes of it already reported. */
  reported: number;
  /** A report sent and not yet taken: its `toMinute`, sent again as it was. */
  pending?: number;
  /** When the VM was first seen gone: the period's end, fixed. */
  endedAt?: number;
}

/** The VM is gone: the period ends. */
export function asleep(state: ComputerState | undefined): boolean {
  return state === undefined || state === "parked" || state === "failed" || state === "deleting" || state === "deleted" || state === "transferred";
}

/** The minute the next report runs to; null: nothing to report yet. */
export function minutesDue(period: AwakePeriod, now: number, gone: boolean): { toMinute: number | null } {
  const elapsed = Math.max(0, now - period.wokeAt) / 60_000;
  const to = gone ? Math.max(1, Math.ceil(elapsed)) : Math.floor(elapsed);
  return { toMinute: to > period.reported ? to : null };
}
