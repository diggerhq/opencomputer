// The CI queue's overflow (work 168 PR 5): the Lambda MicroVM launcher (src/ci-overflow) where the
// environment has the CI_OVERFLOW_* settings, its just-in-time runners minted and removed through
// the queue's GitHub API (the organization's `opencomputer` runner group); without the settings,
// `unavailableOverflow`, and jobs that find no slot wait, then fail with a reason.

import { ciOverflowLauncher, type CiOverflowWiringEnv } from "../../ci-overflow/index.js";
import type { CiGitHub } from "./github-runners.js";
import { type OverflowLauncher, unavailableOverflow } from "./overflow.js";

type Log = (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>) => void;

export function ciQueueOverflow(env: CiOverflowWiringEnv, github: Pick<CiGitHub, "jitRunner" | "deleteRunner">, log?: Log): OverflowLauncher {
  const launcher = ciOverflowLauncher(
    env,
    {
      jitRunner: (job, name) => github.jitRunner({ org: job.org, installationId: job.installationId, name, labels: job.labels }),
      removeRunner: (job, runnerId) => github.deleteRunner({ org: job.org, installationId: job.installationId, runnerId }),
    },
    log,
  );
  return launcher ?? unavailableOverflow;
}
