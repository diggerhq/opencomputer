// The overflow launcher's contract with the CI router (work 168): the router (CiQueue) owns it in
// actors/ci-queue/overflow.ts (exported by its contract.ts), and CloudRunnerOverflow implements it.
// `finish` is called when an overflow job's `workflow_job` completes (or the router gives up on
// one), to tear the overflow runner down and meter its minutes.

import type { CalvinCiSize } from "../host-protocol/frames.js";

/** Runner sizes, `<vCPU>x<GB>` (host-protocol CalvinCiSize). */
export type CiSize = CalvinCiSize;

export type { OverflowFinish, OverflowJob, OverflowLaunch, OverflowLauncher } from "../actors/ci-queue/contract.js";
