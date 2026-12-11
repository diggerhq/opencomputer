// CI overflow billing (serverless-agents-ws work 168): jobs that run on cloud
// overflow runners when an org's computer has no free CI slot.
//
// - Admission (ManagedAgentBillingService.ciOverflowAdmission, before launch):
//   the org is not halted, its prepaid credits are above zero, and this UTC
//   month's overflow spend is under the org's cap. Otherwise a reason, which
//   the router puts on the failed job.
// - Usage (POST /internal/ci-usage, after the job): managed-agents posts the
//   overflow runner's start and end, signed like /internal/agent-runtime-usage. One
//   row per job in ci_overflow_usage (the month's spend the cap reads), then
//   `ci_overflow_minutes` tracked in Autumn under the job's idempotency key.
//
// Pricing: $0.0012 per minute per 2 vCPU of the job's size, minutes rounded
// up per job as GitHub does. The `ci_overflow_minutes` feature's credit cost
// is that $0.0012 (scripts/autumn/autumn.config.ts), so the value tracked is
// minutes x (vCPU / 2).

import {
  getAutumnCustomer,
  projectOrg,
  trackAutumnUsage,
  verifyInternalUsageSignature,
  type AutumnEnv,
} from "./autumn_webhook";

export const CI_OVERFLOW_FEATURE_ID = "ci_overflow_minutes";
export const CI_OVERFLOW_USD_PER_UNIT = 0.0012;
const CREDITS_FEATURE_ID = "credits";
/** Every overflow runner is ended by 8 h; a longer report is wrong, not billable. */
const MAX_JOB_SECONDS = 8 * 60 * 60 + 600;

/** Billing units per minute: one per 2 vCPU of the job's size. */
export const CI_SIZE_UNITS: Record<string, number> = { "2x8": 1, "4x16": 2, "8x32": 4 };

export interface CiOverflowCharge {
  minutes: number;
  units: number;
  costUsd: number;
}

/** Whole minutes, rounded up, times the size's units. */
export function ciOverflowCharge(size: string, seconds: number): CiOverflowCharge | null {
  const perMinute = CI_SIZE_UNITS[size];
  if (!perMinute || !Number.isFinite(seconds) || seconds < 0) return null;
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const units = minutes * perMinute;
  return { minutes, units, costUsd: Math.round(units * CI_OVERFLOW_USD_PER_UNIT * 1e6) / 1e6 };
}

/** The billing month a job belongs to: its start's UTC month. */
export function ciMonth(atMs: number): string {
  return new Date(atMs).toISOString().slice(0, 7);
}

export interface CiOverflowAdmission {
  allowed: boolean;
  reason: "halted" | "insufficient_credits" | "cap_reached" | null;
  spentUsd: number;
}

/** The rule: not halted, credits above zero, and spend under the cap (a cap of 0 refuses all). */
export function decideCiOverflowAdmission(p: {
  halted: boolean;
  creditsRemaining: number | null;
  spentUsd: number;
  capUsd: number;
}): CiOverflowAdmission {
  const spentUsd = Math.round(p.spentUsd * 1e6) / 1e6;
  if (p.halted) return { allowed: false, reason: "halted", spentUsd };
  if (p.creditsRemaining === null || p.creditsRemaining <= 0) return { allowed: false, reason: "insufficient_credits", spentUsd };
  if (!(p.capUsd > 0) || spentUsd >= p.capUsd) return { allowed: false, reason: "cap_reached", spentUsd };
  return { allowed: true, reason: null, spentUsd };
}

export async function ciOverflowSpentUsd(db: D1Database, orgID: string, month: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM ci_overflow_usage WHERE org_id = ?1 AND month = ?2`)
    .bind(orgID, month)
    .first<{ spent: number }>();
  return row?.spent ?? 0;
}

/** This UTC month's overflow, for the dashboard's `/ci` usage line. */
export async function ciOverflowMonthUsage(
  db: D1Database,
  orgID: string,
  now: number = Date.now(),
): Promise<{ since: string; overflowMinutes: number; overflowCents: number }> {
  const month = ciMonth(now);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(minutes), 0) AS minutes, COALESCE(SUM(cost_usd), 0) AS spent
         FROM ci_overflow_usage WHERE org_id = ?1 AND month = ?2`,
    )
    .bind(orgID, month)
    .first<{ minutes: number; spent: number }>();
  return {
    since: `${month}-01T00:00:00.000Z`,
    overflowMinutes: row?.minutes ?? 0,
    overflowCents: Math.round((row?.spent ?? 0) * 100 * 10_000) / 10_000,
  };
}

export async function ciOverflowAdmission(
  env: AutumnEnv,
  orgID: string,
  capUsd: number,
  now: number = Date.now(),
): Promise<CiOverflowAdmission> {
  const [org, spentUsd, customer] = await Promise.all([
    env.OPENCOMPUTER_DB.prepare(`SELECT is_halted FROM orgs WHERE id = ?1`).bind(orgID).first<{ is_halted: number }>(),
    ciOverflowSpentUsd(env.OPENCOMPUTER_DB, orgID, ciMonth(now)),
    getAutumnCustomer(env, orgID),
  ]);
  return decideCiOverflowAdmission({
    halted: org?.is_halted === 1,
    creditsRemaining: customer?.balances?.[CREDITS_FEATURE_ID]?.remaining ?? null,
    spentUsd,
    capUsd,
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export async function ciUsageInternal(req: Request, env: AutumnEnv): Promise<Response> {
  const rawBody = await req.text();
  const refused = await verifyInternalUsageSignature(req, rawBody, env.AGENT_RUNTIME_USAGE_HMAC_SECRET);
  if (refused) return refused;

  let p: {
    org_id?: string;
    job_id?: number;
    size?: string;
    region?: string;
    instance_id?: string;
    started_at?: string;
    ended_at?: string;
    idempotency_key?: string;
  };
  try {
    p = JSON.parse(rawBody);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  if (!p.org_id || !Number.isSafeInteger(p.job_id) || !p.instance_id || !p.idempotency_key) {
    return json({ error: "org_id, job_id, instance_id and idempotency_key required" }, 400);
  }
  const startedAt = Date.parse(p.started_at ?? "");
  const endedAt = Date.parse(p.ended_at ?? "");
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
    return json({ error: "started_at and ended_at must be times, in order" }, 400);
  }
  const seconds = Math.min((endedAt - startedAt) / 1000, MAX_JOB_SECONDS);
  const charge = ciOverflowCharge(p.size ?? "", seconds);
  if (!charge) return json({ error: "unsupported size" }, 400);

  // The row first: it is what the cap reads, and a retry finds it (one per job).
  await env.OPENCOMPUTER_DB.prepare(
    `INSERT INTO ci_overflow_usage
       (org_id, job_id, month, size, region, instance_id, started_at, ended_at, minutes, units, cost_usd, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
     ON CONFLICT (org_id, job_id) DO NOTHING`,
  )
    .bind(
      p.org_id,
      p.job_id,
      ciMonth(startedAt),
      p.size,
      p.region ?? null,
      p.instance_id,
      Math.floor(startedAt / 1000),
      Math.floor(endedAt / 1000),
      charge.minutes,
      charge.units,
      charge.costUsd,
      Math.floor(Date.now() / 1000),
    )
    .run();

  try {
    const remaining = await trackAutumnUsage(env, {
      customerID: p.org_id,
      featureID: CI_OVERFLOW_FEATURE_ID,
      value: charge.units,
      idempotencyKey: p.idempotency_key,
    });
    if (remaining !== null && remaining <= 0) await projectOrg(env, p.org_id);
  } catch (err) {
    console.error(`ci usage: track ${p.org_id} job ${p.job_id}:`, (err as Error).message);
    return json({ error: "billing provider unavailable" }, 502);
  }
  return json({ ok: true, org_id: p.org_id, job_id: p.job_id, ...charge });
}
