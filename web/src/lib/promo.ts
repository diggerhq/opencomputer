import type { BillingPromo } from '@/api/schemas'
import { PLAN_OFFERS, type PaidPlanId } from '@/lib/billing-onramp'

// The Black Friday / Cyber Monday 2026 deal: Pro and Max at half price with
// double the work minutes, locked for 12 months for the first workspaces to
// claim it and 3 months after that. The edge owns the offer and who may claim
// it (GET /billing/promo); the dashboard only shows it and passes the id with
// the plan checkout.
export const BFCM_PROMO_ID = 'bfcm2026'

// What a plan costs this org right now. `normal*` is set only while a deal
// applies, so the card can strike the usual price through.
export interface PlanPricing {
  priceUsd: number
  minutes: number
  normalPriceUsd: number | null
  normalMinutes: number | null
}

// Whether a checkout opened now would claim the deal: it is running, this org
// may claim it, and hasn't already.
export function promoApplies(
  promo: BillingPromo | undefined,
  now = Date.now(),
): boolean {
  return (
    !!promo &&
    promo.active &&
    promo.eligible &&
    promo.claim == null &&
    new Date(promo.endsAt).getTime() > now
  )
}

// The deal's price for `plan` when this org would get it (or already holds it
// on that plan); the normal catalog price otherwise.
export function planPricing(
  plan: PaidPlanId,
  promo: BillingPromo | undefined,
  now = Date.now(),
): PlanPricing {
  const normal = PLAN_OFFERS[plan]
  const deal = promo?.plans[plan]
  const discounted =
    !!deal &&
    (promoApplies(promo, now) || activeClaim(promo, now)?.plan === plan)
  if (!discounted)
    return {
      priceUsd: normal.priceUsd,
      minutes: normal.minutes,
      normalPriceUsd: null,
      normalMinutes: null,
    }
  return {
    priceUsd: deal.price,
    minutes: deal.minutes,
    normalPriceUsd: deal.normalPrice,
    normalMinutes: deal.normalMinutes,
  }
}

// How long the price is locked for whoever claims next: 12 months while early
// spots remain, 3 after.
export function promoMonths(promo: Pick<BillingPromo, 'earlyLeft'>): 3 | 12 {
  return promo.earlyLeft > 0 ? 12 : 3
}

// The price lock, never how many early spots are left.
// "The first 50 workspaces keep it for 12 months, later ones for 3." /
// "Claim now to lock it in for 3 months."
export function promoTermText(
  promo: Pick<BillingPromo, 'earlyCap' | 'earlyLeft'>,
): string {
  return promo.earlyLeft > 0
    ? `The first ${promo.earlyCap} workspaces keep it for 12 months, later ones for 3.`
    : 'Claim now to lock it in for 3 months.'
}

const pad = (n: number) => String(n).padStart(2, '0')

// "2d 04h 12m" a day or more out, "04h 12m 09s" inside the last day, null
// once it has passed.
export function countdownText(endsAt: string, now = Date.now()): string | null {
  const ms = new Date(endsAt).getTime() - now
  if (!(ms > 0)) return null
  const totalSeconds = Math.floor(ms / 1000)
  const days = Math.floor(totalSeconds / 86_400)
  const hours = Math.floor((totalSeconds % 86_400) / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  return days > 0
    ? `${days}d ${pad(hours)}h ${pad(minutes)}m`
    : `${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s`
}

// Why a `?promo=` link isn't giving this org the deal, or null if it is (or
// the offer is unknown, e.g. the endpoint failed, in which case the page just
// shows normal prices).
export function promoUnavailableText(
  promo: BillingPromo | undefined,
  now = Date.now(),
): string | null {
  if (!promo || promoApplies(promo, now)) return null
  if (promo.claim) return null
  if (!promo.active || new Date(promo.endsAt).getTime() <= now)
    return 'The Black Friday deal has ended. Plans are at their normal price.'
  return "The Black Friday deal is for workspaces that aren't on a paid plan yet, so this workspace keeps its current price."
}

// The site's deal CTAs link `/?plan=pro|max&promo=bfcm2026`; the params
// survive login via returnTo. A plain `/?plan=` lands in the product on the
// trial (plan_intent is recorded at signup), but a deal link means "claim it",
// so it opens Billing with that plan's checkout and the promo carried along.
export function promoIntentPath(params: URLSearchParams): string | null {
  if (params.get('promo') !== BFCM_PROMO_ID) return null
  const plan = params.get('plan')
  const next = new URLSearchParams()
  if (plan === 'pro' || plan === 'max') next.set('plan', plan)
  next.set('promo', BFCM_PROMO_ID)
  next.set('from', 'signup')
  return `/billing?${next.toString()}#plans`
}

// The deal this org holds, while its locked price still runs.
export function activeClaim(
  promo: BillingPromo | undefined,
  now = Date.now(),
): BillingPromo['claim'] {
  const claim = promo?.claim ?? null
  return claim && new Date(claim.endsAt).getTime() > now ? claim : null
}

// "Pro $10/mo, Max $100/mo, double the minutes"
export function promoOfferText(promo: Pick<BillingPromo, 'plans'>): string {
  return `Pro $${promo.plans.pro.price}/mo, Max $${promo.plans.max.price}/mo, double the minutes`
}

// "12-month price lock for the first 50 workspaces" / "3-month price lock"
export function promoLockText(
  promo: Pick<BillingPromo, 'earlyCap' | 'earlyLeft'>,
): string {
  return promo.earlyLeft > 0
    ? `12-month price lock for the first ${promo.earlyCap} workspaces`
    : '3-month price lock'
}

// Where the in-app deal prompts send people: that plan's checkout on Billing
// with the deal carried along, or the plan picker. `from` attributes the
// checkout like billingActionHref does.
export function promoHref(plan?: PaidPlanId, from?: 'warning'): string {
  const params = new URLSearchParams()
  if (plan) params.set('plan', plan)
  params.set('promo', BFCM_PROMO_ID)
  if (from) params.set('from', from)
  return `/billing?${params.toString()}#plans`
}

// The app-wide banner can be dismissed for the rest of the (local) day, so it
// comes back once a day while the deal runs.
export function promoBannerKey(now = Date.now()): string {
  const d = new Date(now)
  return `oc.promo.${BFCM_PROMO_ID}.banner.${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

// The welcome popup shows once per org.
export function promoWelcomeKey(orgId: string): string {
  return `oc.promo.${BFCM_PROMO_ID}.welcome.${orgId}`
}

// A brand-new org is in setup. The deal waits until they have asked for
// something (or a session already exists). Keys are per org, like the welcome.
function promoHoldKey(orgId: string): string {
  return `oc.promo.${BFCM_PROMO_ID}.hold.${orgId}`
}

function promoValueKey(orgId: string): string {
  return `oc.promo.${BFCM_PROMO_ID}.value.${orgId}`
}

let promoGateVersion = 0
const promoGateListeners = new Set<() => void>()

function readPromoFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) != null
  } catch {
    return false
  }
}

function writePromoFlag(key: string): void {
  try {
    localStorage.setItem(key, '1')
  } catch {
    // storage unavailable; the gate just stays as it was
  }
}

function notifyPromoGate(): void {
  promoGateVersion += 1
  for (const listener of promoGateListeners) listener()
}

export function subscribePromoGate(listener: () => void): () => void {
  promoGateListeners.add(listener)
  return () => promoGateListeners.delete(listener)
}

/** Ask every promo surface to read storage again (a dismiss in one of them). */
export function refreshPromoSurfaces(): void {
  notifyPromoGate()
}

export function getPromoGateVersion(): number {
  return promoGateVersion
}

/** Setup is on screen and this org has not reached a first session. */
export function holdPromoForFirstRun(orgId: string): void {
  if (!orgId || readPromoFlag(promoValueKey(orgId))) return
  if (readPromoFlag(promoHoldKey(orgId))) return
  writePromoFlag(promoHoldKey(orgId))
  notifyPromoGate()
}

/** A session exists, or the person just sent their first task. */
export function releasePromoAfterFirstValue(orgId: string): void {
  if (!orgId || readPromoFlag(promoValueKey(orgId))) return
  writePromoFlag(promoValueKey(orgId))
  notifyPromoGate()
}

export function promoFirstValueReached(orgId: string): boolean {
  return !!orgId && readPromoFlag(promoValueKey(orgId))
}

/** True while setup should stay free of the deal. */
export function promoHeldForFirstRun(orgId: string): boolean {
  return (
    !!orgId &&
    readPromoFlag(promoHoldKey(orgId)) &&
    !readPromoFlag(promoValueKey(orgId))
  )
}
