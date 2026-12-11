// A CI job as the dashboard's /ci page shows it (web src/managed-agents/ci-api.ts ciJobSchema): its
// status in the page's words, where it ran, why OpenComputer failed it, and how long it ran.
//
// Invariants:
// - A job OpenComputer failed is `failed` with its reason code, whatever GitHub later says of it.
// - `minutes` counts from the start on our runner (or overflow) to the end, or to now while running.

import type { CiJobView } from "./contract.js";
import type { CiJob } from "./store.js";

const CONCLUSIONS: Record<string, string> = {
  success: "succeeded",
  failure: "failed",
  timed_out: "failed",
  startup_failure: "failed",
  cancelled: "cancelled",
  skipped: "cancelled",
  neutral: "succeeded",
};

export function jobStatus(job: CiJob): string {
  if (job.failCode) return "failed";
  switch (job.state) {
    case "queued":
    case "assigned":
      return "queued";
    case "running":
    case "overflow":
      return "running";
    case "rejecting":
    case "failed":
      return "failed";
    case "done":
      if (job.conclusion) return CONCLUSIONS[job.conclusion] ?? job.conclusion;
      return job.reason === "timed out" ? "failed" : "cancelled";
  }
}

export function jobView(job: CiJob, now: number): CiJobView {
  const ran = job.ranOn !== null && job.startedAt !== null ? (job.endedAt ?? now) - job.startedAt : null;
  return {
    id: String(job.jobId),
    repository: job.repository,
    workflow: job.workflow ?? "",
    job: job.jobName ?? "",
    label: job.labels.find((l) => /^opencomputer(-|$)/i.test(l)) ?? job.labels[0] ?? "",
    ranOn: job.ranOn,
    status: jobStatus(job),
    reason: job.failCode,
    message: job.failCode ? job.reason : null,
    minutes: ran === null ? null : Math.max(0, Math.round(ran / 6_000) / 10),
    url: job.url,
    at: new Date(job.queuedAt).toISOString(),
  };
}
