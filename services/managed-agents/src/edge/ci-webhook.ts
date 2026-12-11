// GitHub `workflow_job` webhooks for OpenComputer CI (work 168 PR 4). receiveGitHubWebhook verifies
// the signature and hands the payload here; this reads the job, finds the organization that holds
// the installation (D1 github_installation_orgs) and gives the event to its CiQueue object.
//
// A job is ours when its `runs-on` labels name a size: `opencomputer` (2x8), `opencomputer-4cpu`
// (4x16), `opencomputer-8cpu` (8x32); the largest named wins. Any other job, or an `opencomputer-…`
// label this does not know, is left for whatever runner it names.
//
// Invariants:
// - Nothing here trusts the payload beyond its shape: the signature was checked by the caller.
// - A `queued` job goes to one organization: of those holding the installation, the first (by
//   account id) with CI on, else the first. Later events go to every holder; a queue that does not
//   know the job ignores it.

import type { CalvinCiSize } from "../host-protocol/frames.js";
import { ciQueueOf, orgOf, type ActorEnv } from "../actors/addresses.js";
import type { CiJobEvent, CiJobOutcome } from "../actors/ci-queue/contract.js";
import { holdersOf, type InstallationHolder } from "./github-installation-index.js";

export interface CiWebhookEnv extends ActorEnv {
  SERVERLESS_AGENTS_DB: D1Database;
}

const SIZE_LABELS: Record<string, CalvinCiSize> = { opencomputer: "2x8", "opencomputer-4cpu": "4x16", "opencomputer-8cpu": "8x32" };
const SIZE_ORDER: CalvinCiSize[] = ["2x8", "4x16", "8x32"];
const ACTIONS = new Set(["queued", "in_progress", "completed"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The size a job's labels ask for; null when the job is not ours. */
export function ciSizeOf(labels: string[]): CalvinCiSize | null {
  let size: CalvinCiSize | null = null;
  for (const raw of labels) {
    const label = raw.toLowerCase();
    if (label !== "opencomputer" && !label.startsWith("opencomputer-")) continue;
    const named = SIZE_LABELS[label];
    if (!named) return null;
    if (!size || SIZE_ORDER.indexOf(named) > SIZE_ORDER.indexOf(size)) size = named;
  }
  return size;
}

/** The event without its holder (`installationId` is filled per organization), or why it is not ours. */
export function parseWorkflowJob(payload: Record<string, unknown>, deliveryId: string | null): Omit<CiJobEvent, "installationId"> | { skip: string } {
  const action = payload.action;
  if (typeof action !== "string" || !ACTIONS.has(action)) return { skip: "action" };
  const job = payload.workflow_job;
  const repo = payload.repository;
  const installation = payload.installation;
  if (!isRecord(job) || !isRecord(repo) || !isRecord(installation)) return { skip: "shape" };
  const labels = Array.isArray(job.labels) ? job.labels.filter((l): l is string => typeof l === "string") : [];
  const size = ciSizeOf(labels);
  if (!size) return { skip: "labels" };
  if (typeof job.id !== "number" || typeof job.run_id !== "number" || typeof installation.id !== "number") return { skip: "shape" };
  if (typeof repo.full_name !== "string" || typeof job.head_sha !== "string") return { skip: "shape" };
  if (!deliveryId) return { skip: "delivery" };
  const org = isRecord(payload.organization) && typeof payload.organization.login === "string" ? payload.organization.login : null;
  return {
    action: action as CiJobEvent["action"],
    deliveryId,
    jobId: job.id,
    runId: job.run_id,
    githubInstallationId: installation.id,
    org,
    repository: repo.full_name,
    privateRepository: repo.private === true,
    headSha: job.head_sha,
    labels,
    size,
    ...(typeof job.runner_id === "number" && job.runner_id > 0 ? { runnerId: job.runner_id } : {}),
    ...(typeof job.runner_name === "string" ? { runnerName: job.runner_name } : {}),
    ...(typeof job.conclusion === "string" || job.conclusion === null ? { conclusion: job.conclusion as string | null } : {}),
    ...(typeof job.html_url === "string" ? { htmlUrl: job.html_url } : {}),
    ...(typeof job.workflow_name === "string" ? { workflowName: job.workflow_name } : {}),
    ...(typeof job.name === "string" ? { jobName: job.name } : {}),
  };
}

/** Of the organizations holding the installation, the one a queued job goes to. */
export async function chooseHolder(holders: InstallationHolder[], ciEnabled: (accountId: string) => Promise<boolean>): Promise<InstallationHolder | null> {
  if (holders.length <= 1) return holders[0] ?? null;
  for (const holder of holders) {
    if (await ciEnabled(holder.accountId).catch(() => false)) return holder;
  }
  return holders[0]!;
}

export interface CiWebhookResult {
  handled: boolean;
  skip?: string;
  outcomes?: CiJobOutcome[];
}

export async function receiveWorkflowJob(env: CiWebhookEnv, payload: Record<string, unknown>, deliveryId: string | null): Promise<CiWebhookResult> {
  if (!env.CI_QUEUE) return { handled: false, skip: "not_deployed" };
  const parsed = parseWorkflowJob(payload, deliveryId);
  if ("skip" in parsed) return { handled: false, skip: parsed.skip };
  const holders = await holdersOf(env.SERVERLESS_AGENTS_DB, parsed.githubInstallationId);
  const targets =
    parsed.action === "queued"
      ? [await chooseHolder(holders, async (accountId) => (await orgOf(env, accountId).ciSettings()).enabled)].filter((h): h is InstallationHolder => h !== null)
      : holders;
  if (!targets.length) return { handled: false, skip: "no_organization" };
  const outcomes: CiJobOutcome[] = [];
  for (const holder of targets) {
    outcomes.push(await ciQueueOf(env, holder.accountId)!.jobEvent(holder.accountId, { ...parsed, installationId: holder.installationId }));
  }
  return { handled: outcomes.some((o) => o.outcome === "taken"), outcomes };
}
