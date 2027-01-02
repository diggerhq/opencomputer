// Burst machine billing (serverless-agents-ws work 224 step 6, design 036): an organization's burst machines are
// billed per machine-minute while awake, waking included, from prepaid credits up to the org's monthly cap. The CI
// overflow path (ci_usage.ts), for machines:
//
// - Admission (ManagedAgentBillingService.machinesAdmission, before a wake and every few minutes while awake): not
//   halted, prepaid credits above zero, this UTC month's machine spend under the cap. The same rule as CI overflow
//   (decideCiOverflowAdmission): an org without credits never wakes a burst machine.
// - Usage (ManagedAgentBillingService.machineUsage): the machine's Computer reports whole minutes awake as they pass,
//   each report under its own key. One row per report in machine_usage (the month's spend the cap reads), then
//   `machine_spend` tracked in Autumn in micro-dollars, so the rate is this file's, not the catalog's.
//
// Always-on machines are billed flat monthly (always_on.ts) and never reported here.

import { getAutumnCustomer, projectOrg, trackAutumnUsage, type AutumnEnv } from "./autumn_webhook";
import { ciMonth, decideCiOverflowAdmission, type CiOverflowAdmission } from "./ci_usage";

export const MACHINE_SPEND_FEATURE_ID = "machine_spend";
/** Dollars per burst machine-minute (Mohamed, design 036: $0.03). */
export const MACHINE_MINUTE_USD = 0.03;
const CREDITS_FEATURE_ID = "credits";
/** One report covers at most a day; a longer one is wrong, not billable. */
const MAX_REPORT_MINUTES = 24 * 60;

export interface MachineUsage {
  /** The extra machine, `mc_` + 16. */
  machine: string;
  /** When the awake period began (its wake), ms. */
  wokeAt: number;
  /** Whole minutes of the period this report covers: `fromMinute` (inclusive) to `toMinute` (exclusive). */
  fromMinute: number;
  toMinute: number;
}

export interface MachineUsageReply {
  ok: boolean;
  minutes: number;
  costUsd: number;
  /** Prepaid credits left after the report; null when Autumn did not say. */
  remaining: number | null;
}

export async function machineSpentUsd(db: D1Database, orgID: string, month: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM machine_usage WHERE org_id = ?1 AND month = ?2`)
    .bind(orgID, month)
    .first<{ spent: number }>();
  return row?.spent ?? 0;
}

export interface MachineMonthUsage {
  since: string;
  minutes: number;
  cents: number;
  machines: Array<{ machine: string; minutes: number; cents: number }>;
}

/** This UTC month's burst machine use, in all and per machine, for the Machines tab. */
export async function machineMonthUsage(db: D1Database, orgID: string, now: number = Date.now()): Promise<MachineMonthUsage> {
  const month = ciMonth(now);
  const { results } = await db
    .prepare(
      `SELECT machine_id AS machine, COALESCE(SUM(minutes), 0) AS minutes, COALESCE(SUM(cost_usd), 0) AS spent FROM machine_usage WHERE org_id = ?1 AND month = ?2 GROUP BY machine_id ORDER BY machine_id`,
    )
    .bind(orgID, month)
    .all<{ machine: string; minutes: number; spent: number }>();
  const machines = (results ?? []).map((r) => ({ machine: r.machine, minutes: r.minutes, cents: toCents(r.spent) }));
  const minutes = machines.reduce((sum, m) => sum + m.minutes, 0);
  const spent = (results ?? []).reduce((sum, r) => sum + r.spent, 0);
  return { since: `${month}-01T00:00:00.000Z`, minutes, cents: toCents(spent), machines };
}

const toCents = (usd: number): number => Math.round(usd * 100 * 10_000) / 10_000;

export async function machinesAdmission(env: AutumnEnv, orgID: string, capUsd: number, now: number = Date.now()): Promise<CiOverflowAdmission> {
  const [org, spentUsd, customer] = await Promise.all([
    env.OPENCOMPUTER_DB.prepare(`SELECT is_halted FROM orgs WHERE id = ?1`).bind(orgID).first<{ is_halted: number }>(),
    machineSpentUsd(env.OPENCOMPUTER_DB, orgID, ciMonth(now)),
    getAutumnCustomer(env, orgID),
  ]);
  return decideCiOverflowAdmission({
    halted: org?.is_halted === 1,
    creditsRemaining: customer?.balances?.[CREDITS_FEATURE_ID]?.remaining ?? null,
    spentUsd,
    capUsd,
  });
}

/** Records and bills one report. The same report again (a retry) is billed once. */
export async function machineUsage(env: AutumnEnv, orgID: string, u: MachineUsage): Promise<MachineUsageReply> {
  if (!/^mc_[a-z0-9]{16}$/.test(u.machine)) throw new Error("machine is an extra machine's id");
  if (!Number.isSafeInteger(u.wokeAt) || u.wokeAt <= 0) throw new Error("wokeAt is a time");
  if (!Number.isSafeInteger(u.fromMinute) || !Number.isSafeInteger(u.toMinute) || u.fromMinute < 0 || u.toMinute <= u.fromMinute) {
    throw new Error("fromMinute and toMinute are whole minutes, in order");
  }
  const minutes = Math.min(u.toMinute - u.fromMinute, MAX_REPORT_MINUTES);
  const costUsd = Math.round(minutes * MACHINE_MINUTE_USD * 1e6) / 1e6;
  const key = `machine-${orgID}-${u.machine}-${u.wokeAt}-${u.fromMinute}-${u.toMinute}`;
  // The row first: it is what the cap reads, and a retry finds it.
  await env.OPENCOMPUTER_DB.prepare(
    `INSERT INTO machine_usage (org_id, machine_id, woke_at, from_minute, to_minute, month, minutes, cost_usd, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (org_id, machine_id, woke_at, from_minute) DO NOTHING`,
  )
    .bind(orgID, u.machine, u.wokeAt, u.fromMinute, u.toMinute, ciMonth(u.wokeAt + u.fromMinute * 60_000), minutes, costUsd, Math.floor(Date.now() / 1000))
    .run();
  const remaining = await trackAutumnUsage(env, {
    customerID: orgID,
    featureID: MACHINE_SPEND_FEATURE_ID,
    value: Math.round(costUsd * 1e6),
    idempotencyKey: key,
  });
  if (remaining !== null && remaining <= 0) await projectOrg(env, orgID);
  return { ok: true, minutes, costUsd, remaining };
}
