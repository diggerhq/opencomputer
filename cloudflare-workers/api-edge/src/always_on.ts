// Always-on machines (serverless-agents-ws work 224 step 5, design 036 section 2): machines beyond an organization's
// first that never sleep, billed flat per machine per month on the plan's invoice. One Autumn add-on plan,
// `always_on_machine` (scripts/autumn/autumn.config.ts), whose prepaid quantity is the number of machines paid for.
// The platform asks here before it counts a machine as always on: raising the count buys the units first (the card on
// file is charged, prorated, as Autumn does for every add-on), and only paid units become always-on machines.

import { getAutumnCustomer, type AutumnApiEnv, type AutumnCustomer } from "./autumn_webhook";

export const ALWAYS_ON_PLAN_ID = "always_on_machine";
export const ALWAYS_ON_FEATURE_ID = "always_on_machines";
/** Dollars per always-on machine per month (Mohamed, 2027-01-01). Autumn holds the price; this is what the API says. */
export const ALWAYS_ON_MONTHLY_USD = 600;
const DEFAULT_BASE_URL = "https://api.useautumn.com/v1";

export interface AlwaysOnReply {
  ok: boolean;
  /** Always-on machines paid for after the call. */
  paid: number;
  /** When refused: "no_payment_method" | "halted" | "billing_error". */
  reason?: string;
}

/** How many always-on machines the customer pays for: the add-on's prepaid quantity, while it is active. */
export function paidAlwaysOn(customer: AutumnCustomer | null): number {
  if (!customer) return 0;
  const active = (customer.subscriptions ?? []).some((s) => s.plan_id === ALWAYS_ON_PLAN_ID && (!s.status || s.status === "active"));
  if (!active) return 0;
  const granted = customer.balances?.[ALWAYS_ON_FEATURE_ID]?.granted ?? 0;
  return Number.isInteger(granted) && granted > 0 ? granted : 0;
}

/**
 * Sets the number of always-on machines paid for to `count`. More: the add-on is attached with that quantity, charged
 * to the card on file (never a hosted checkout: without a card it is refused). Fewer: the quantity goes down, and to 0
 * the add-on is cancelled at the period's end, so what is paid for runs until then.
 */
export async function setAlwaysOnMachines(env: AutumnApiEnv & { OPENCOMPUTER_DB: D1Database }, orgID: string, count: number): Promise<AlwaysOnReply> {
  if (!Number.isInteger(count) || count < 0) throw new Error("count is a whole number");
  const [customer, org] = await Promise.all([
    getAutumnCustomer(env, orgID),
    env.OPENCOMPUTER_DB.prepare("SELECT is_halted FROM orgs WHERE id = ?1").bind(orgID).first<{ is_halted: number }>(),
  ]);
  const paid = paidAlwaysOn(customer);
  if (count === paid) return { ok: true, paid };
  if (count > paid && org?.is_halted === 1) return { ok: false, paid, reason: "halted" };
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const headers = { Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`, "content-type": "application/json" };
  try {
    if (count === 0) {
      const resp = await fetch(`${base}/cancel`, { method: "POST", headers, body: JSON.stringify({ customer_id: orgID, product_id: ALWAYS_ON_PLAN_ID, cancel_immediately: false }) });
      if (!resp.ok) throw new Error(`autumn cancel ${resp.status}: ${await resp.text()}`);
      return { ok: true, paid: 0 };
    }
    const resp = await fetch(`${base}/attach`, {
      method: "POST",
      headers,
      body: JSON.stringify({ customer_id: orgID, product_id: ALWAYS_ON_PLAN_ID, options: [{ feature_id: ALWAYS_ON_FEATURE_ID, quantity: count }] }),
    });
    if (!resp.ok) throw new Error(`autumn attach ${resp.status}: ${await resp.text()}`);
    const d = (await resp.json()) as { code?: string };
    // No card to charge: Autumn made a checkout instead. Nothing is bought.
    if (d.code === "checkout_created") return { ok: false, paid, reason: "no_payment_method" };
    return { ok: true, paid: count };
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "billing.always_on_failed", org: orgID, count, message: String((error as Error)?.message ?? error) }));
    return { ok: false, paid, reason: "billing_error" };
  }
}
