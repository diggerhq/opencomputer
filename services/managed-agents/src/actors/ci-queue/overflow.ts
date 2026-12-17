// Overflow (work 168 PR 5): where a job goes when the organization's computer has no free slot and
// overflow is on. The launcher (src/ci-overflow, CloudRunnerOverflow) runs it on a cloud runner after
// billing admits it (credits and the month's cap), and meters its minutes when `finish` is called.
// Environments without the CI_OVERFLOW_* settings get `unavailableOverflow`, and such jobs wait for
// a slot, then fail with a reason.
//
// Invariants:
// - `launch` never throws; a job it does not take is `refused` (billing said no: the reason the job
//   fails with at its deadline, and its dashboard code `credits_empty`, `cap_reached`, ...) or
//   `unavailable`.
// - A launched runner's slot is not on the computer: the queue holds no units for it.
// - A `free` runner (the organization's computer was preparing its first golden) is never admitted
//   by billing, metered or reserved against the cap: we pay for it.
// - Until `finish` has metered it, every other overflow runner counts against the cap at its projected cost
//   (at least RESERVE_MINUTES of its size), so a burst of launches cannot overshoot the cap.

import type { CalvinCiSize } from "../../host-protocol/frames.js";

export interface OverflowJob {
  accountId: string;
  org: string;
  installationId: string;
  /**
   * The overflow runner's number, unique in the organization's queue (its runner row): the cloud
   * runner's agent knows its job by it. Not a GitHub job id: GitHub gives the runner whichever
   * queued job its labels cover.
   */
  jobId: number;
  /** The JIT runner's name, unique: a retried launch of the same runner is the same cloud runner. */
  name: string;
  size: CalvinCiSize;
  labels: string[];
  /** The organization's cap on this month's overflow spend, in dollars. */
  capUsd: number;
  /**
   * What the organization's overflow jobs not yet metered may still cost, in dollars: admission
   * counts it, with this job's own reservation, on top of the month's metered spend.
   */
  reservedUsd?: number;
  /** The job's timeout, when known (GitHub's default is 360; the webhook does not carry it). */
  timeoutMinutes?: number;
  /** Ours to pay (the computer is preparing its first golden): no billing admission. */
  free?: boolean;
}

export type OverflowLaunch =
  /** `ref` names the overflow runner for `finish`; `runnerId` is the JIT runner it registered. */
  | { outcome: "launched"; ref: string; runnerId?: number; runnerName?: string }
  /** Overflow will not take it: the reason the job fails with. */
  | { outcome: "refused"; reason: string; code?: string }
  | { outcome: "unavailable"; reason: string; code?: string };

export interface OverflowFinish {
  accountId: string;
  /**
   * What it is metered under (once per organization and id): the GitHub job it ran, or, for a
   * cloud runner no job is known to have run on, minus its runner number (OverflowJob.jobId).
   */
  jobId: number;
  size: CalvinCiSize;
  ref: string;
  /** Launched `free`: ended, never metered. */
  free?: boolean;
}

export interface OverflowLauncher {
  launch(job: OverflowJob): Promise<OverflowLaunch>;
  /**
   * Ends the job's overflow runner and meters it. Idempotent; throws when the usage did not reach billing,
   * and the queue calls it again. Absent: nothing to end.
   */
  finish?(done: OverflowFinish): Promise<unknown>;
}

/** No overflow pool in this environment (no CI_OVERFLOW_* settings). */
export const unavailableOverflow: OverflowLauncher = {
  async launch() {
    return { outcome: "unavailable", reason: "overflow is not available here" };
  },
};

/** Overflow's price per minute per 2 vCPU of the job's size (api-edge ci_usage.ts CI_OVERFLOW_USD_PER_UNIT). */
export const OVERFLOW_USD_PER_UNIT_MINUTE = 0.0012;
/** Billing units per minute: one per 2 vCPU of the label's size (api-edge CI_SIZE_UNITS). */
export const OVERFLOW_BILLING_UNITS: Record<CalvinCiSize, number> = { "2x8": 1, "4x16": 2, "8x32": 4 };
/** What an overflow launch reserves against the cap until it is metered. */
export const RESERVE_MINUTES = 30;

/** A job's projected overflow cost: its minutes so far, and never less than RESERVE_MINUTES. */
export function overflowReserveUsd(size: CalvinCiSize, elapsedMs: number): number {
  const minutes = Math.max(RESERVE_MINUTES, Math.ceil(Math.max(0, elapsedMs) / 60_000));
  return Math.round(minutes * OVERFLOW_BILLING_UNITS[size] * OVERFLOW_USD_PER_UNIT_MINUTE * 1e6) / 1e6;
}
