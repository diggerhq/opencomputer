// The overflow launcher's contract with the CI router (work 168). PR 4 (the router, CiQueue) defines
// OverflowLauncher in actors/ci-queue/overflow.ts with `unavailableOverflow` wired in; these types
// are structurally the same, so MicrovmOverflow drops in there. `finish` is new: the router calls it
// when an overflow job's `workflow_job` completes (or it gives up on one), to tear the MicroVM down
// and meter its minutes.

/** Runner sizes, `<vCPU>x<GB>` (host-protocol CalvinCiSize). */
export type CiSize = "2x8" | "4x16" | "8x32";

export interface OverflowJob {
  accountId: string;
  org: string;
  installationId: string;
  jobId: number;
  size: CiSize;
  labels: string[];
  /** The organization's monthly overflow cap (OrgSettings.ci), USD. */
  capUsd: number;
  /** The job's timeout, when known; GitHub's default is 360. */
  timeoutMinutes?: number;
}

/** `launched.ref` names the MicroVM for `finish`; `refused` is billing's no (cap, credits), `unavailable` is ours. */
export type OverflowLaunch =
  | { outcome: "launched"; ref: string }
  | { outcome: "refused"; reason: string }
  | { outcome: "unavailable"; reason: string };

export interface OverflowFinish {
  accountId: string;
  jobId: number;
  size: CiSize;
  ref: string;
}

export interface OverflowLauncher {
  /** Never throws: every failure is an outcome. */
  launch(job: OverflowJob): Promise<OverflowLaunch>;
}
