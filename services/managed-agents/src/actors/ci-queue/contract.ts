// The CI queue (work 168 PR 4): one CiQueueDurableObject per organization, named by its id, takes
// the organization's GitHub Actions jobs labelled `opencomputer*` and runs each on the organization's
// computer, on overflow (PR 5), or fails it with a reason. Its RPC methods and values; types only, but
// for overflow's contract (overflow.ts), which the launcher in src/ci-overflow implements.

import type { CalvinCiSize } from "../../host-protocol/frames.js";

export type { OverflowFinish, OverflowJob, OverflowLaunch, OverflowLauncher } from "./overflow.js";
export { overflowReserveUsd } from "./overflow.js";

/** A `workflow_job` webhook, as the edge read it (ci-webhook.ts). */
export interface CiJobEvent {
  action: "queued" | "in_progress" | "completed";
  /** `x-github-delivery`: a redelivery of one already taken does nothing. */
  deliveryId: string;
  /** GitHub's job id. */
  jobId: number;
  runId: number;
  /** The installation, as the Account object names it (`ghi_…`), and GitHub's number for it. */
  installationId: string;
  githubInstallationId: number;
  /** The GitHub organization's login; null for a personal account's installation (no CI there). */
  org: string | null;
  repository: string;
  /** False for a public repository: CI never runs strangers' pull requests on the computer. */
  privateRepository: boolean;
  headSha: string;
  /** The job's `runs-on` labels. */
  labels: string[];
  size: CalvinCiSize;
  /** On `in_progress` and `completed`: the runner GitHub gave it. */
  runnerId?: number;
  runnerName?: string;
  /** On `completed`. */
  conclusion?: string | null;
  htmlUrl?: string;
  workflowName?: string;
  jobName?: string;
}

/** What the queue did with an event. */
export interface CiJobOutcome {
  /** `duplicate`: a delivery or a job already taken. */
  outcome: "taken" | "duplicate" | "ignored";
  state?: string;
}

export interface CiQueueRpc {
  /** The account this queue is for: the first call names it, later ones must agree. */
  jobEvent(accountId: string, event: CiJobEvent): Promise<CiJobOutcome>;
  /** The queue's slots, waiting jobs, overflow use and newest jobs (GET /computer/ci, the dashboard's /ci). */
  status(): Promise<CiQueueStatus>;
}

/** web src/managed-agents/ci-api.ts ciStatusSchema, less `github` (http/api/ci-status.ts adds it). */
export interface CiQueueStatus {
  /** Slot units: 1 per 2 vCPU / 8 GB job. */
  slots: { guaranteed: number; burst: number; busy: number };
  queued: number;
  /** This calendar month's overflow (PR 5 meters it; zero until then). */
  usage: { since: string; overflowMinutes: number; overflowCents: number };
  /** Newest first. */
  jobs: CiJobView[];
}

export type CiJobState =
  /** Waiting for a slot, a waking computer, or the plan. */
  | "queued"
  /** A runner was sent to the computer; its slot units are held. */
  | "assigned"
  /** GitHub started it on one of our runners. */
  | "running"
  /** Handed to overflow (PR 5). */
  | "overflow"
  /** Failed with a reason: a reject runner took it (`rejecting`), or only the check run says why (`failed`). */
  | "rejecting"
  | "failed"
  /** GitHub says it completed (or it ran on a runner that is not ours). */
  | "done";

/** web ci-api.ts ciJobSchema. */
export interface CiJobView {
  id: string;
  repository: string;
  workflow: string;
  job: string;
  /** The `runs-on` label the job asked for. */
  label: string;
  /** `computer`, `overflow`, or null when it never started on ours. */
  ranOn: string | null;
  /** `queued`, `running`, `succeeded`, `failed`, `cancelled`. */
  status: string;
  /** Why OpenComputer failed it (web lib/ci.ts CI_REASONS keys, or another code); null when it did not. */
  reason: string | null;
  message: string | null;
  minutes: number | null;
  url: string | null;
  /** When it was queued, ISO 8601. */
  at: string;
}
