// Overflow (work 168 PR 5): where a job goes when the organization's computer has no free slot and
// overflow is on. PR 5 launches a Lambda MicroVM runner, checks the balance and the month's cap, and
// meters `ci_overflow_minutes`; until then the launcher is unavailable and the job waits for a slot.
//
// Invariants:
// - `launch` never throws; a job it does not take is `refused` (with the reason the job fails with
//   at its deadline, and its dashboard code: `credits_empty`, `cap_reached`) or `unavailable`.
// - A launched job's slot is not on the computer: the queue holds no units for it.

import type { CalvinCiSize } from "../../host-protocol/frames.js";

export interface OverflowJob {
  accountId: string;
  org: string;
  installationId: string;
  jobId: number;
  size: CalvinCiSize;
  labels: string[];
  /** The organization's cap on this month's overflow spend, in dollars. */
  capUsd: number;
}

export type OverflowLaunch =
  | { outcome: "launched"; ref: string }
  /** Overflow will not take it: the reason the job fails with. */
  | { outcome: "refused"; reason: string; code?: string }
  | { outcome: "unavailable"; reason: string; code?: string };

export interface OverflowLauncher {
  launch(job: OverflowJob): Promise<OverflowLaunch>;
}

/** PR 4's launcher: no overflow pool yet. */
export const unavailableOverflow: OverflowLauncher = {
  async launch() {
    return { outcome: "unavailable", reason: "overflow is not available yet" };
  },
};
