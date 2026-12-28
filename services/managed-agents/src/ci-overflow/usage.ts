// CI overflow usage: one finished overflow job posted to the public edge (api-edge
// `/internal/ci-usage`), which records it against the organization's monthly cap and tracks
// `ci_overflow_minutes` in Autumn. Signed like agent runtime usage (runtime-usage.ts), with the same
// secret. The job id is the idempotency key: a retried post never bills twice.

import { hmacSha256Hex, type AgentRuntimeUsageConfig } from "../edge/runtime-usage.js";
import type { CiSize } from "./contract.js";

export const CI_USAGE_PATH = "/internal/ci-usage";

export interface CiOverflowUsage {
  orgId: string;
  jobId: number;
  size: CiSize;
  region: string;
  /** The overflow runner instance. */
  instanceId: string;
  startedAtMs: number;
  endedAtMs: number;
}

export function ciUsageIdempotencyKey(orgId: string, jobId: number): string {
  return `ci-overflow-${orgId}-${jobId}`;
}

export async function postCiUsage(
  config: AgentRuntimeUsageConfig,
  usage: CiOverflowUsage,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!config.OPENCOMPUTER_APP_URL || !config.BLUE_USAGE_HMAC_SECRET) {
    throw new Error("CI usage delivery is not configured");
  }
  const endpoint = new URL(CI_USAGE_PATH, config.OPENCOMPUTER_APP_URL);
  const body = JSON.stringify({
    org_id: usage.orgId,
    job_id: usage.jobId,
    size: usage.size,
    region: usage.region,
    instance_id: usage.instanceId,
    started_at: new Date(usage.startedAtMs).toISOString(),
    ended_at: new Date(usage.endedAtMs).toISOString(),
    idempotency_key: ciUsageIdempotencyKey(usage.orgId, usage.jobId),
  });
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = await hmacSha256Hex(config.BLUE_USAGE_HMAC_SECRET, `${timestamp}.${endpoint.pathname}.${body}`);
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Timestamp": timestamp, "X-Signature": signature },
    body,
  });
  if (!response.ok) throw new Error(`CI usage endpoint returned ${response.status}`);
}
