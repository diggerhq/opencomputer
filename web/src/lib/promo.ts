import type { BillingPromo } from '@/api/schemas'
import { PLAN_OFFERS, type PaidPlanId } from '@/lib/billing-onramp'

// Plan offers from the edge (GET /billing/promo, serverless-agents-ws 169):
// the org's running claim's offer, else the current one. The edge owns who
// may claim and applies the Max first month to a Max checkout on its own; the
// dashboard only shows prices.

// Max at $20 the first month, then $200/mo, once per workspace that has never
// paid.
export const MAX_FIRST_MONTH_PROMO_ID = 'max_first_month'

// The Black Friday 2026 deal, ended. Its claims keep their locked price until
// they run out, so the claim still shows.
export const BFCM_PROMO_ID = 'bfcm2026'

// What a plan costs this org right now. `normal*` is set only while an offer
// applies, so the card can show the usual price too. `firstMonth`: `priceUsd`
// is the first month only, then `normalPriceUsd` a month.
export interface PlanPricing {
  priceUsd: number
  minutes: number
  normalPriceUsd: number | null
  normalMinutes: number | null
  firstMonth: boolean
}

// Whether a Max checkout opened now would get the first month at the offer
// price: the edge offers it and this org may still claim it.
export function firstMonthApplies(promo: BillingPromo | undefined): boolean {
  return (
    !!promo &&
    promo.id === MAX_FIRST_MONTH_PROMO_ID &&
    promo.active &&
    promo.eligible &&
    promo.claim == null &&
    !!promo.plans.max
  )
}

// The offer's price for `plan` when this org would get it (the Max first
// month) or holds it on that plan (a claim still running); the catalog price
// otherwise.
export function planPricing(
  plan: PaidPlanId,
  promo: BillingPromo | undefined,
  now = Date.now(),
): PlanPricing {
  const normal = PLAN_OFFERS[plan]
  const deal = promo?.plans[plan]
  const discounted =
    !!deal &&
    ((plan === 'max' && firstMonthApplies(promo)) ||
      activeClaim(promo, now)?.plan === plan)
  if (!deal || !discounted)
    return {
      priceUsd: normal.priceUsd,
      minutes: normal.minutes,
      normalPriceUsd: null,
      normalMinutes: null,
      firstMonth: false,
    }
  return {
    priceUsd: deal.price,
    minutes: deal.minutes,
    normalPriceUsd: deal.normalPrice,
    normalMinutes:
      deal.minutes === deal.normalMinutes ? null : deal.normalMinutes,
    firstMonth: promo?.id === MAX_FIRST_MONTH_PROMO_ID,
  }
}

// The offer this org holds, while its price still runs.
export function activeClaim(
  promo: BillingPromo | undefined,
  now = Date.now(),
): BillingPromo['claim'] {
  const claim = promo?.claim ?? null
  return claim && new Date(claim.endsAt).getTime() > now ? claim : null
}
