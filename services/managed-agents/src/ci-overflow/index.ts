// Builds the CI overflow launcher from a Worker's environment (work 168 PR 5). The CI router
// (CiQueue, actors/ci-queue/overflow-wiring.ts) wires it in place of `unavailableOverflow`, with its
// GitHub runner API for the JIT runners; without the AWS settings there is no overflow and the
// router keeps failing such jobs with a reason.

import type { ManagedAgentBillingService } from "../edge/billing-admission.js";
import type { AgentRuntimeUsageConfig } from "../edge/runtime-usage.js";
import type { OverflowJob } from "./contract.js";
import { ciOverflowConfig, CloudRunnerOverflow, type CiOverflowEnv, type JitRunner, type CloudRunnerOverflowDeps } from "./launcher.js";
import { d1CiImageStore, selectImageVersion } from "./images.js";
import { runnerClient } from "./provider.js";
import { postCiUsage } from "./usage.js";

export type { CiSize, OverflowFinish, OverflowJob, OverflowLaunch, OverflowLauncher } from "./contract.js";
export { CloudRunnerOverflow } from "./launcher.js";
export { ciImageBuilderConfig, reconcileCiImages, d1CiImageStore, type CiImageBuilderEnv } from "./images.js";

export interface CiOverflowWiringEnv extends CiOverflowEnv, AgentRuntimeUsageConfig {
  OPENCOMPUTER_BILLING?: ManagedAgentBillingService;
  /** ci_runner_images: the versions the platform built (images.ts). */
  SERVERLESS_AGENTS_DB?: D1Database;
}

export interface CiOverflowRunners {
  jitRunner(job: OverflowJob, name: string): Promise<JitRunner>;
  removeRunner(job: OverflowJob, runnerId: number): Promise<void>;
}

/** Null when this environment has no overflow (no AWS settings). */
export function ciOverflowLauncher(
  env: CiOverflowWiringEnv,
  runners: CiOverflowRunners,
  log?: CloudRunnerOverflowDeps["log"],
): CloudRunnerOverflow | null {
  const config = ciOverflowConfig(env);
  if (!config) return null;
  return new CloudRunnerOverflow({
    config,
    cloud: runnerClient(config.credentials),
    async admission(accountId, capUsd) {
      const billing = env.OPENCOMPUTER_BILLING;
      // Overflow spends credits: with no billing service to ask, it is refused, never free.
      if (!billing?.ciOverflowAdmission) return { allowed: false, reason: "billing_unavailable" };
      return billing.ciOverflowAdmission(accountId, capUsd);
    },
    jitRunner: runners.jitRunner,
    removeRunner: runners.removeRunner,
    usage: (usage) => postCiUsage(env, usage),
    imageVersion: (region, tier, arn) =>
      selectImageVersion(config.imageVersion, env.SERVERLESS_AGENTS_DB ? d1CiImageStore(env.SERVERLESS_AGENTS_DB) : null, region, tier, arn),
    log,
  });
}
