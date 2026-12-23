// Plan promotions over HTTP, and the sweep that ends them (offer and claims:
// promo_claims.ts).
//
//   GET  /api/public/promo/:id       — anonymous, CORS *, cacheable 30s (site, signup)
//   GET  /api/dashboard/billing/promo — the org's offer (its running claim's, else
//                                        the current one), eligibility and claim
//   POST /api/dashboard/billing/autumn/plan { plan, promo? } — dashboard.ts, via
//        promoCheckout (a promo asked for) or autoPromoCheckout (plan=max)
//
// A `customize` offer (BFCM) is Autumn's per-customer price and minutes on
// billing.attach; when the claim's months are up, runPromoRevertSweep sets the
// catalog price and minutes back (billing.update) in the last days of that
// billing cycle, so the next renewal bills the catalog price. A `coupon` offer
// (Max first month) attaches the catalog plan with an Autumn reward on the first
// invoice: Stripe renews at the catalog price, and the sweep skips its claims.

import {
  autumnRevertUsagePlan,
  getAutumnCustomer,
  type AutumnApiEnv,
  type AutumnCustomer,
} from "./autumn_webhook";
import {
  AUTO_MAX_PROMO,
  REVERTED_PROMO_IDS,
  claimSummary,
  currentPromo,
  getPromoClaim,
  orgPaidHistory,
  promoActive,
  promoByID,
  promoEligible,
  publicPromoBody,
  reservePromoClaim,
  type DashboardPromoBody,
  type PaidHistory,
  type PromoClaimRow,
  type PromoOffer,
  type PromoPlan,
  type PublicPromoBody,
} from "./promo_claims";

export const PUBLIC_PROMO_PREFIX = "/api/public/promo/";

const PUBLIC_CACHE_SEC = 30;
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// Per-isolate memo of the public body, so a burst of site visitors costs one
// D1 read per isolate per window rather than one each.
const publicMemo = new Map<string, { atMs: number; body: PublicPromoBody }>();

/** GET|OPTIONS /api/public/promo/:id */
export async function handlePublicPromo(req: Request, db: D1Database, path: string, nowMs = Date.now()): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json({ error: "method not allowed" }, 405, CORS_HEADERS);
  }
  const offer = promoByID(decodeURIComponent(path.slice(PUBLIC_PROMO_PREFIX.length)));
  if (!offer) return json({ error: "unknown promo" }, 404, CORS_HEADERS);
  let body: PublicPromoBody;
  const memo = publicMemo.get(offer.id);
  if (memo && nowMs - memo.atMs < PUBLIC_CACHE_SEC * 1_000) {
    body = { ...memo.body, active: promoActive(offer, nowMs) };
  } else {
    try {
      body = await publicPromoBody(db, offer, nowMs);
    } catch (err) {
      console.error("promo: public body", err);
      return json({ error: "promo unavailable" }, 503, { ...CORS_HEADERS, "cache-control": "no-store" });
    }
    publicMemo.set(offer.id, { atMs: nowMs, body });
  }
  return json(body, 200, {
    ...CORS_HEADERS,
    "cache-control": `public, max-age=${PUBLIC_CACHE_SEC}`,
  });
}

/** Test hook: forget the public memo. */
export function resetPublicPromoMemo(): void {
  publicMemo.clear();
}

/** GET /api/dashboard/billing/promo — the offer, the org's eligibility and its claim. */
export async function dashboardPromo(
  db: D1Database,
  orgID: string,
  offer: PromoOffer,
  nowMs = Date.now(),
): Promise<DashboardPromoBody> {
  // The D1 projection is enough for the badge; the checkout below re-checks
  // against Autumn itself.
  const [pub, claim, paid] = await Promise.all([
    publicPromoBody(db, offer, nowMs),
    getPromoClaim(db, offer, orgID),
    orgPaidHistory(db, orgID),
  ]);
  return { ...pub, eligible: promoEligible(offer, nowMs, claim, paid), claim: claimSummary(claim) };
}

/**
 * The offer the org's dashboard shows: the one it holds a running claim on (so
 * a Black Friday price lock stays visible), else the current offer.
 */
export async function orgPromoOffer(db: D1Database, orgID: string, nowMs = Date.now()): Promise<PromoOffer> {
  const held = await db
    .prepare("SELECT promo_id FROM promo_claims WHERE org_id = ?1 AND status = 'active' ORDER BY activated_at DESC LIMIT 1")
    .bind(orgID)
    .first<{ promo_id: string }>();
  return promoByID(held?.promo_id) ?? currentPromo(nowMs);
}

export function hasActivePaidPlan(customer: AutumnCustomer | null): boolean {
  return (customer?.subscriptions ?? []).some(
    (s) => (s.plan_id === "pro" || s.plan_id === "max") && (!s.status || s.status === "active"),
  );
}

/**
 * The org's paid history from D1 and from Autumn together: Autumn lists a paid
 * subscription in any state (active, scheduled, past due, cancelling) that D1
 * may not have projected yet.
 */
export async function paidHistory(db: D1Database, orgID: string, customer: AutumnCustomer | null): Promise<PaidHistory> {
  const d1 = await orgPaidHistory(db, orgID);
  const activePaid = hasActivePaidPlan(customer);
  const listed = (customer?.subscriptions ?? []).some((s) => s.plan_id === "pro" || s.plan_id === "max");
  return { activePaid, everPaid: d1.everPaid || listed };
}

export type PromoCheckout =
  | {
      ok: true;
      offer: PromoOffer;
      customer: AutumnCustomer | null;
      /** What the caller passes to billing.attach: customize, or a coupon. */
      attach: { customize: { price: number; workMinutes: number } } | { rewardId: string };
    }
  | { ok: false; status: number; error: string };

/**
 * Admits a promo checkout for POST /billing/autumn/plan: an open offer that
 * covers the plan, an eligible org (checked against Autumn, not the
 * projection), and its claim reserved. The caller attaches with `attach`
 * (customize or a coupon) and passes `customer` on.
 */
export async function promoCheckout(
  env: AutumnApiEnv & { OPENCOMPUTER_DB: D1Database },
  orgID: string,
  promoID: string,
  plan: PromoPlan,
  nowMs = Date.now(),
): Promise<PromoCheckout> {
  const offer = promoByID(promoID);
  if (!offer) return { ok: false, status: 400, error: `unknown promo '${promoID}'` };
  if (!promoActive(offer, nowMs)) return { ok: false, status: 410, error: "this promotion has ended" };
  const terms = offer.plans[plan];
  if (!terms) return { ok: false, status: 400, error: `promo '${promoID}' does not cover this plan` };
  const [customer, existing] = await Promise.all([
    getAutumnCustomer(env, orgID),
    getPromoClaim(env.OPENCOMPUTER_DB, offer, orgID),
  ]);
  const paid = await paidHistory(env.OPENCOMPUTER_DB, orgID, customer);
  if (!promoEligible(offer, nowMs, existing, paid)) {
    return {
      ok: false,
      status: 409,
      error: existing && existing.status !== "pending"
        ? "this workspace has already claimed the promotion"
        : offer.audience === "never_paid"
          ? "the promotion is for workspaces that have not had a paid plan"
          : "the promotion is for workspaces not on a paid plan",
    };
  }
  const claim = await reservePromoClaim(env.OPENCOMPUTER_DB, offer, orgID, plan, nowMs);
  if (!claim) return { ok: false, status: 409, error: "this workspace has already claimed the promotion" };
  const attach = offer.pricing.kind === "coupon"
    ? { rewardId: offer.pricing.rewardId }
    : { customize: { price: terms.price, workMinutes: terms.minutes } };
  return { ok: true, offer, customer, attach };
}

/**
 * A plan=max checkout with no promo asked for: the Max first-month offer when
 * the org is eligible, else null (the catalog price). Never refuses.
 */
export async function autoPromoCheckout(
  env: AutumnApiEnv & { OPENCOMPUTER_DB: D1Database },
  orgID: string,
  plan: PromoPlan,
  nowMs = Date.now(),
): Promise<Extract<PromoCheckout, { ok: true }> | null> {
  if (!AUTO_MAX_PROMO.plans[plan]) return null;
  // D1 alone rules most paid orgs out without a call to Autumn.
  if (AUTO_MAX_PROMO.audience === "never_paid" && (await orgPaidHistory(env.OPENCOMPUTER_DB, orgID)).everPaid) return null;
  const admitted = await promoCheckout(env, orgID, AUTO_MAX_PROMO.id, plan, nowMs);
  return admitted.ok ? admitted : null;
}

// ── revert ─────────────────────────────────────────────────────────────────

const DAY_SEC = 86_400;
// Claims whose term ends within a cycle are looked at; each at most hourly.
const REVERT_LOOKAHEAD_SEC = 35 * DAY_SEC;
const RECHECK_SEC = 3_600;
// A billing period that ends this close to (or after) the claim's end is the
// promo's last one: the claim was activated when its subscription started, so
// the two line up to within the checkout's minutes.
const PERIOD_TOLERANCE_SEC = 3 * DAY_SEC;
// The revert (billing.update, autumnRevertUsagePlan) applies at once with no
// proration: the price change lands at the next renewal, but the minute pool
// drops to the catalog's at once (sandbox, 2026-12-12: a BFCM Max at 50,000
// with 1,000 used went to 25,000 with 1,000 used). So it waits for the last day
// of the promo's last period, leaving the customer the promo minutes they paid
// for until then; the cron checks each claim hourly, ~24 tries before renewal.
const REVERT_LEAD_SEC = DAY_SEC;
// After this many failures a claim is marked revert_failed (for a human to
// look at) but keeps being retried, up to REVERT_GIVE_UP_ATTEMPTS. The second
// round also picks up the claims the old billing.attach revert left in
// revert_failed: every one of those failed on Autumn's plan_already_attached
// (attach can't re-attach the plan a customer is on), so the billing.update
// revert gets a fresh 5 tries at each without a migration.
const MAX_REVERT_ATTEMPTS = 5;
const REVERT_GIVE_UP_ATTEMPTS = 2 * MAX_REVERT_ATTEMPTS;
const SWEEP_BATCH = 25;

// Autumn reports times in milliseconds; older payloads used seconds.
function toSec(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? Math.floor(value) : Math.floor(value / 1_000);
}

export interface PromoRevertResult {
  checked: number;
  reverted: number;
  ended: number;
  failed: number;
}

/**
 * Cron: for each active claim nearing its end, once its subscription is in the
 * last days of the promo's last billing period (or the claim is past its end),
 * set the plan back to its catalog price and minutes (autumnRevertUsagePlan);
 * Stripe bills the catalog price from the next renewal. revert_failed claims
 * are retried up to REVERT_GIVE_UP_ATTEMPTS. A claim whose org has left the
 * promo plan (its subscription gone, or another plan switched to or scheduled) just ends.
 * Only `customize` offers' claims: a coupon claim has nothing to revert.
 */
export async function runPromoRevertSweep(
  env: AutumnApiEnv & { OPENCOMPUTER_DB: D1Database },
  nowMs: number,
): Promise<PromoRevertResult> {
  const nowSec = Math.floor(nowMs / 1_000);
  const out: PromoRevertResult = { checked: 0, reverted: 0, ended: 0, failed: 0 };
  if (REVERTED_PROMO_IDS.length === 0) return out;
  const ids = REVERTED_PROMO_IDS.map((_, i) => `?${i + 5}`).join(", ");
  const due = await env.OPENCOMPUTER_DB.prepare(
    `SELECT * FROM promo_claims
     WHERE (status = 'active' OR (status = 'revert_failed' AND revert_attempts < ?4))
       AND ends_at IS NOT NULL AND ends_at <= ?1
       AND (checked_at IS NULL OR checked_at <= ?2)
       AND promo_id IN (${ids})
     ORDER BY ends_at
     LIMIT ?3`,
  )
    .bind(nowSec + REVERT_LOOKAHEAD_SEC, nowSec - RECHECK_SEC, SWEEP_BATCH, REVERT_GIVE_UP_ATTEMPTS, ...REVERTED_PROMO_IDS)
    .all<PromoClaimRow>();
  for (const claim of due.results ?? []) {
    out.checked++;
    const key = [claim.promo_id, claim.org_id];
    await env.OPENCOMPUTER_DB.prepare(
      "UPDATE promo_claims SET checked_at = ?3 WHERE promo_id = ?1 AND org_id = ?2",
    ).bind(...key, nowSec).run();
    try {
      const customer = await getAutumnCustomer(env, claim.org_id);
      const subs = customer?.subscriptions ?? [];
      const sub = subs.find((s) => s.plan_id === claim.plan && (!s.status || s.status === "active"));
      // Another plan already scheduled for the period end (say Max → Pro)
      // replaces the promo plan by itself; leave it be.
      const changeScheduled = subs.some(
        (s) => (s.plan_id === "pro" || s.plan_id === "max") && s.status === "scheduled",
      );
      // A pending cancellation can still be undone: keep watching, never
      // revert (it would reprice a plan they are leaving).
      if (sub && sub.canceled_at != null && !changeScheduled) continue;
      if (!sub || changeScheduled) {
        await env.OPENCOMPUTER_DB.prepare(
          "UPDATE promo_claims SET status = 'ended' WHERE promo_id = ?1 AND org_id = ?2 AND status IN ('active', 'revert_failed')",
        ).bind(...key).run();
        out.ended++;
        continue;
      }
      // Only in the promo's last billing period: the revert reprices from the
      // next renewal, which must be the first one after the claim's end. Within
      // it, wait for its last REVERT_LEAD_SEC; a claim already past its end
      // (the sweep missed that window) reverts at once.
      const endsAt = claim.ends_at ?? 0;
      const periodEnd = toSec(sub.current_period_end);
      const revertNow = nowSec >= endsAt || (
        periodEnd != null && periodEnd >= endsAt - PERIOD_TOLERANCE_SEC && periodEnd - nowSec <= REVERT_LEAD_SEC
      );
      if (!revertNow) continue;
      await autumnRevertUsagePlan(env, { customerId: claim.org_id, planId: claim.plan });
      await env.OPENCOMPUTER_DB.prepare(
        "UPDATE promo_claims SET status = 'reverted', reverted_at = ?3 WHERE promo_id = ?1 AND org_id = ?2",
      ).bind(...key, nowSec).run();
      out.reverted++;
    } catch (err) {
      out.failed++;
      console.error(`promo: revert org=${claim.org_id} promo=${claim.promo_id}`, err);
      await env.OPENCOMPUTER_DB.prepare(
        `UPDATE promo_claims SET revert_attempts = revert_attempts + 1,
           status = CASE WHEN revert_attempts + 1 >= ?3 THEN 'revert_failed' ELSE status END
         WHERE promo_id = ?1 AND org_id = ?2`,
      ).bind(...key, MAX_REVERT_ATTEMPTS).run();
    }
  }
  return out;
}
