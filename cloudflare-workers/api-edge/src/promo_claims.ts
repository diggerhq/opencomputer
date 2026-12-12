// Plan promotions: the offers and their claims in D1 (promo_claims, migration
// 0026). No Autumn calls here, so autumn_webhook.ts can activate a claim from
// its projection without an import cycle; the HTTP surfaces, checkout and the
// revert sweep are in promo.ts.
//
// Max first month (`max_first_month`, serverless-agents-ws 169): Max at $20
// with its full 25,000 work minutes for one month, then the catalog $200.
// Permanent, once per org, and only for orgs that have never had a paid plan
// (new signups, trials, lapsed trials); a Pro subscriber upgrading pays $200.
// A plan=max checkout applies it on its own when the org is eligible. It is an
// Autumn coupon (reward `max_first_month`, scripts/autumn/autumn.config.ts): a
// one-off $180 off the first invoice of the catalog plan, so Stripe renews at
// $200 with nothing to revert. Its claim only records the once-per-org use.
//
// Black Friday 2026 (`bfcm2026`, ended): Pro $10 with 4,000 work minutes and
// Max $100 with 50,000, claimable until Cyber Monday ended in Los Angeles. The
// first 50 orgs to activate keep it 12 months, everyone after 3; then the plan
// returns to its catalog price and minutes at the end of that billing cycle.
// Kept so its claims still activate, show and revert.

export type PromoPlan = "pro" | "max";

export interface PromoPlanTerms {
  price: number;
  minutes: number;
  normalPrice: number;
  normalMinutes: number;
}

export interface PromoOffer {
  id: string;
  /** Unix ms; claims are accepted strictly before it. null: no end. */
  endsAtMs: number | null;
  earlyCap: number;
  earlyMonths: number;
  lateMonths: number;
  /** The plans the offer covers, a subset of pro and max. */
  plans: Partial<Record<PromoPlan, PromoPlanTerms>>;
  /**
   * Who may claim besides the one-claim-per-org rule: `no_active_paid`, any
   * org not on an active Pro or Max subscription right now (unless
   * PROMO_ALLOWS_EXISTING_PAID); `never_paid`, only an org that has never had
   * a paid plan.
   */
  audience: "no_active_paid" | "never_paid";
  /**
   * How checkout prices it: `customize`, Autumn's per-customer price and
   * minutes on billing.attach, which runPromoRevertSweep undoes when the
   * claim's months are up; `coupon`, the catalog plan with an Autumn reward
   * (`rewardId`) on the first invoice, which needs no revert.
   */
  pricing: { kind: "customize" } | { kind: "coupon"; rewardId: string };
}

export const BFCM_2026: PromoOffer = {
  id: "bfcm2026",
  // 2026-11-30 23:59 America/Los_Angeles (PST, UTC-8).
  endsAtMs: Date.parse("2026-12-01T07:59:00Z"),
  earlyCap: 50,
  earlyMonths: 12,
  lateMonths: 3,
  plans: {
    pro: { price: 10, minutes: 4_000, normalPrice: 20, normalMinutes: 2_000 },
    max: { price: 100, minutes: 50_000, normalPrice: 200, normalMinutes: 25_000 },
  },
  audience: "no_active_paid",
  pricing: { kind: "customize" },
};

export const MAX_FIRST_MONTH: PromoOffer = {
  id: "max_first_month",
  endsAtMs: null,
  // No early slots: every claim gets the one month.
  earlyCap: 0,
  earlyMonths: 1,
  lateMonths: 1,
  plans: {
    max: { price: 20, minutes: 25_000, normalPrice: 200, normalMinutes: 25_000 },
  },
  audience: "never_paid",
  // $200 - $180 one-off = $20 for the first month; minutes are the catalog's.
  pricing: { kind: "coupon", rewardId: "max_first_month" },
};

// Whether an org already on an active paid Pro or Max subscription may claim a
// `no_active_paid` offer. Off: such offers are for new paid subscribers (trial
// and free orgs included). Flip this one constant to open them to existing
// customers.
export const PROMO_ALLOWS_EXISTING_PAID = false;

const PROMOS: Record<string, PromoOffer> = { [BFCM_2026.id]: BFCM_2026, [MAX_FIRST_MONTH.id]: MAX_FIRST_MONTH };

// The offer a plan=max checkout applies without being asked, when the org is
// eligible.
export const AUTO_MAX_PROMO = MAX_FIRST_MONTH;

// The offers whose claims runPromoRevertSweep reverts (coupon claims need none).
export const REVERTED_PROMO_IDS: readonly string[] = Object.values(PROMOS)
  .filter((o) => o.pricing.kind === "customize")
  .map((o) => o.id);

export function promoByID(id: string | null | undefined): PromoOffer | null {
  return (id && Object.hasOwn(PROMOS, id) && PROMOS[id]) || null;
}

export function promoActive(offer: PromoOffer, nowMs: number): boolean {
  return offer.endsAtMs == null || nowMs < offer.endsAtMs;
}

/**
 * The offer the dashboard shows now: a running time-limited one first (a
 * sale), else the permanent first-month offer.
 */
export function currentPromo(nowMs: number): PromoOffer {
  const sale = Object.values(PROMOS).find((o) => o.endsAtMs != null && promoActive(o, nowMs));
  return sale ?? MAX_FIRST_MONTH;
}

export type PromoClaimStatus = "pending" | "active" | "reverted" | "ended" | "revert_failed";

export interface PromoClaimRow {
  promo_id: string;
  org_id: string;
  plan: PromoPlan;
  status: PromoClaimStatus;
  early_slot: number | null;
  months: number | null;
  claimed_at: number;
  activated_at: number | null;
  ends_at: number | null;
  checked_at: number | null;
  revert_attempts: number;
  reverted_at: number | null;
}

/** The public body (GET /api/public/promo/:id). */
export interface PublicPromoBody {
  id: string;
  active: boolean;
  /** null: the offer has no end. */
  endsAt: string | null;
  earlyCap: number;
  earlyLeft: number;
  plans: Partial<Record<PromoPlan, PromoPlanTerms>>;
}

export interface DashboardPromoBody extends PublicPromoBody {
  eligible: boolean;
  claim: { plan: PromoPlan; months: number; endsAt: string } | null;
}

export async function earlySlotsTaken(db: D1Database, offer: PromoOffer): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM promo_claims WHERE promo_id = ?1 AND early_slot IS NOT NULL")
    .bind(offer.id)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function publicPromoBody(db: D1Database, offer: PromoOffer, nowMs: number): Promise<PublicPromoBody> {
  const taken = offer.earlyCap > 0 ? await earlySlotsTaken(db, offer) : 0;
  return {
    id: offer.id,
    active: promoActive(offer, nowMs),
    endsAt: offer.endsAtMs == null ? null : new Date(offer.endsAtMs).toISOString().replace(".000Z", "Z"),
    earlyCap: offer.earlyCap,
    earlyLeft: Math.max(0, offer.earlyCap - taken),
    plans: offer.plans,
  };
}

export async function getPromoClaim(db: D1Database, offer: PromoOffer, orgID: string): Promise<PromoClaimRow | null> {
  return db
    .prepare("SELECT * FROM promo_claims WHERE promo_id = ?1 AND org_id = ?2")
    .bind(offer.id, orgID)
    .first<PromoClaimRow>();
}

/** What an org has paid for, as far as eligibility goes. */
export interface PaidHistory {
  /** On an active Pro or Max subscription now. */
  activePaid: boolean;
  /** Has ever had a Pro or Max subscription (activePaid included). */
  everPaid: boolean;
}

/**
 * What D1 knows of an org's paid history, without asking Autumn: its projected
 * plan (orgs.usage_plan), the first time a projection saw it on a paid plan
 * (orgs.paid_plan_at, migration 0028) and any promo claim that was ever
 * activated (activation needs a paid plan). An org that paid and lapsed before
 * paid_plan_at existed, with no claim, is invisible here; promo.ts adds what
 * Autumn still lists.
 */
export async function orgPaidHistory(db: D1Database, orgID: string): Promise<PaidHistory> {
  const claimed = `EXISTS (SELECT 1 FROM promo_claims c WHERE c.org_id = o.id AND c.status <> 'pending')`;
  let row: { usage_plan: string | null; paid_plan_at: number | null; claimed: number } | null;
  try {
    row = await db
      .prepare(`SELECT o.usage_plan, o.paid_plan_at, ${claimed} AS claimed FROM orgs o WHERE o.id = ?1`)
      .bind(orgID)
      .first();
  } catch {
    // Before migration 0028: no paid_plan_at yet.
    row = await db
      .prepare(`SELECT o.usage_plan, NULL AS paid_plan_at, ${claimed} AS claimed FROM orgs o WHERE o.id = ?1`)
      .bind(orgID)
      .first();
  }
  const activePaid = row?.usage_plan === "pro" || row?.usage_plan === "max";
  return { activePaid, everPaid: activePaid || row?.paid_plan_at != null || Number(row?.claimed ?? 0) > 0 };
}

/**
 * Whether an org may start a promo checkout: the offer is open, the org has no
 * claim past pending (one claim per org), and it fits the offer's audience
 * (`never_paid`: no paid plan ever; `no_active_paid`: none now, unless
 * PROMO_ALLOWS_EXISTING_PAID).
 */
export function promoEligible(
  offer: PromoOffer,
  nowMs: number,
  claim: Pick<PromoClaimRow, "status"> | null,
  paid: PaidHistory,
): boolean {
  if (!promoActive(offer, nowMs)) return false;
  if (claim && claim.status !== "pending") return false;
  if (offer.audience === "never_paid") return !paid.everPaid;
  if (paid.activePaid && !PROMO_ALLOWS_EXISTING_PAID) return false;
  return true;
}

export function claimSummary(claim: PromoClaimRow | null): DashboardPromoBody["claim"] {
  if (!claim || claim.status === "pending" || claim.months == null || claim.ends_at == null) return null;
  return { plan: claim.plan, months: claim.months, endsAt: new Date(claim.ends_at * 1_000).toISOString() };
}

/**
 * Reserves the org's claim as it opens the promo checkout. A pending claim
 * follows the latest plan chosen; an activated (or finished) one is never
 * replaced. The org's pending claims on other offers go: they are abandoned
 * checkouts (one that was paid would have made this org ineligible), and left
 * in place the next paid projection would activate them too. Returns the
 * claim, or null when the org has already used the promo.
 */
export async function reservePromoClaim(
  db: D1Database,
  offer: PromoOffer,
  orgID: string,
  plan: PromoPlan,
  nowMs: number,
): Promise<PromoClaimRow | null> {
  await db
    .prepare("DELETE FROM promo_claims WHERE org_id = ?1 AND promo_id <> ?2 AND status = 'pending'")
    .bind(orgID, offer.id)
    .run();
  await db
    .prepare(
      `INSERT INTO promo_claims (promo_id, org_id, plan, status, claimed_at)
       VALUES (?1, ?2, ?3, 'pending', ?4)
       ON CONFLICT (promo_id, org_id) DO UPDATE SET plan = excluded.plan, claimed_at = excluded.claimed_at
       WHERE promo_claims.status = 'pending'`,
    )
    .bind(offer.id, orgID, plan, Math.floor(nowMs / 1_000))
    .run();
  const claim = await getPromoClaim(db, offer, orgID);
  if (!claim || claim.status !== "pending" || claim.plan !== plan) return null;
  return claim;
}

/** `ms` plus whole calendar months, in UTC, clamped to the month's last day. */
export function addMonthsUTC(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

const EARLY_COUNT = "(SELECT COUNT(*) FROM promo_claims WHERE promo_id = ?1 AND early_slot IS NOT NULL)";

/**
 * Turns the org's pending claim active once Autumn shows it on a paid plan,
 * taking the next early slot while any are left. Race-safe: the count and the
 * write are one statement, which D1 runs serially, and the unique slot index
 * refuses a duplicate slot outright (then the claim takes the late term).
 * Returns whether this call activated the claim.
 */
export async function activatePromoClaim(
  db: D1Database,
  orgID: string,
  paidPlan: string,
  nowMs: number,
): Promise<boolean> {
  if (paidPlan !== "pro" && paidPlan !== "max") return false;
  let activated = false;
  for (const offer of Object.values(PROMOS)) {
    // A claim only ever covers a plan its offer prices.
    if (!offer.plans[paidPlan]) continue;
    const nowSec = Math.floor(nowMs / 1_000);
    const earlyEnds = Math.floor(addMonthsUTC(nowMs, offer.earlyMonths) / 1_000);
    const lateEnds = Math.floor(addMonthsUTC(nowMs, offer.lateMonths) / 1_000);
    const pending = "WHERE promo_id = ?1 AND org_id = ?2 AND status = 'pending'";
    let res;
    try {
      res = await db
        .prepare(
          `UPDATE promo_claims SET status = 'active', plan = ?3, activated_at = ?4,
             early_slot = CASE WHEN ${EARLY_COUNT} < ?5 THEN ${EARLY_COUNT} + 1 ELSE NULL END,
             months     = CASE WHEN ${EARLY_COUNT} < ?5 THEN ?6 ELSE ?7 END,
             ends_at    = CASE WHEN ${EARLY_COUNT} < ?5 THEN ?8 ELSE ?9 END
           ${pending}`,
        )
        .bind(offer.id, orgID, paidPlan, nowSec, offer.earlyCap, offer.earlyMonths, offer.lateMonths, earlyEnds, lateEnds)
        .run();
    } catch (err) {
      if (!/UNIQUE/i.test(String(err))) throw err;
      res = await db
        .prepare(
          `UPDATE promo_claims SET status = 'active', plan = ?3, activated_at = ?4,
             early_slot = NULL, months = ?5, ends_at = ?6
           ${pending}`,
        )
        .bind(offer.id, orgID, paidPlan, nowSec, offer.lateMonths, lateEnds)
        .run();
    }
    if (Number(res.meta?.changes ?? 0) > 0) activated = true;
  }
  return activated;
}
