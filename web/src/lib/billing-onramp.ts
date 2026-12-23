import posthog from 'posthog-js'
import { USAGE_PLAN_NAMES } from '@/lib/plan-label'
import { metaInitiateCheckout, metaPurchase } from '@/lib/meta-pixel'

// Payment on-ramp experiment (header pill, warning banner, post-session
// upsell). Set the build-time value to "0" to fall back to the halt-only
// behaviour.
export const billingOnrampV2Enabled =
  import.meta.env.VITE_BILLING_ONRAMP_V2 !== '0'

export type UsagePlanId = 'trial' | 'base' | 'pro' | 'max'
export type PaidPlanId = 'pro' | 'max'

// Work-minute plans (serverless-agents-ws 086, 169): a 3-day trial with 600
// work minutes and $10 of model credits for orgs that started one, then Max
// ($200/mo, 25,000 min), $20 the first month for a workspace that has never
// paid. Pro ($20/mo, 2,000 min) is no longer sold; its existing subscribers
// keep it. Past the allowance, work draws prepaid credits at $0.01/min, bought
// in packs.
export const TRIAL_DAYS = 3
export const TRIAL_MINUTES = 600
export const TRIAL_CREDITS_USD = 10
/**
 * Whether setup offers OpenComputer credits as a way in. Off for now: a wave
 * of signups came for the free model credits, so new setups bring their own
 * Claude or ChatGPT plan. Turn back on to restore the credits cards.
 */
export const OFFER_CREDITS = false
export const OVERAGE_USD_PER_MINUTE = 0.01
export const CREDIT_PACKS_USD = [10, 50, 200] as const
export type CreditPackUsd = (typeof CREDIT_PACKS_USD)[number]

// The plans on sale: Max only. Pro appears only to orgs on it (169).
export const PAID_PLANS: PaidPlanId[] = ['max']

export const PLAN_OFFERS: Record<
  PaidPlanId,
  { priceUsd: number; minutes: number }
> = {
  pro: { priceUsd: 20, minutes: 2_000 },
  max: { priceUsd: 200, minutes: 25_000 },
}

// Max's first month for a workspace that has never paid (the edge's
// `max_first_month` offer, applied to a Max checkout on its own).
export const MAX_FIRST_MONTH_USD = 20

export const PLAN_NAMES: Record<UsagePlanId, string> = USAGE_PLAN_NAMES

// The one plan prompts sell.
export const UPGRADE_PLAN = 'max' as const satisfies PaidPlanId
export type UpgradePlanId = PaidPlanId

// "Max ($200/mo)", "Pro ($20/mo)".
export function planPriceLabel(plan: PaidPlanId): string {
  return `${PLAN_NAMES[plan]} ($${PLAN_OFFERS[plan].priceUsd}/mo)`
}

// What Max costs this org: "$20 the first month, then $200/mo" while it may
// still get the first-month offer, else "$200/mo".
export function maxPriceText(firstMonth: boolean): string {
  const monthly = `$${PLAN_OFFERS.max.priceUsd}/mo`
  return firstMonth
    ? `$${MAX_FIRST_MONTH_USD} the first month, then ${monthly}`
    : monthly
}

// The upgrade call to action: "Upgrade to Max — $20 the first month, then
// $200/mo" or "Upgrade to Max ($200/mo)".
export function maxUpgradeLabel(firstMonth: boolean): string {
  return firstMonth
    ? `Upgrade to ${PLAN_NAMES.max} — ${maxPriceText(true)}`
    : `Upgrade to ${planPriceLabel('max')}`
}

// How a prompt that doesn't name a plan sends people to Billing.
export const CHOOSE_PLAN_LABEL = 'Upgrade to Max'

// Composer and new-session gates while halted; the halt modal says why.
export const WORK_PAUSED = 'Work is paused.'
export const WORK_PAUSED_TITLE = `${WORK_PAUSED} Open Billing to resume.`

export const TRIAL_OVER = 'Your free trial is over.'
export const TRIAL_PAYWALL = `${TRIAL_OVER} Get Max for ${maxPriceText(true)}, to keep going.`

// The plan an org is prompted to upgrade to: Max, for everyone not on it.
export function upgradePlanFor(plan: UsagePlanId): UpgradePlanId | null {
  return plan === 'max' ? null : 'max'
}

// No plan → the picker on the Billing page.
export function upgradeHref(plan?: PaidPlanId): string {
  return plan ? `/billing?plan=${plan}` : '/billing#plans'
}

// When a switch to `target` takes effect: upgrades now, $200 → $20 at the end
// of the period (the edge asks Autumn for the same).
export function planChangeTiming(
  current: UsagePlanId,
  target: PaidPlanId,
): 'now' | 'period_end' {
  return current === 'max' && target === 'pro' ? 'period_end' : 'now'
}

// Whether a halt stops agent sessions. Mirrors the edge's managed-agent
// admission (getManagedAgentBillingAdmission): a paid org halted by the old
// credit rule (`credits_exhausted`, or no reason recorded) keeps running on the
// fallback model; every work-minute halt stops it.
export function haltBlocksAgents(
  billing:
    | { isHalted: boolean; usagePlan: UsagePlanId; haltReason?: string | null }
    | undefined,
): boolean {
  if (!billing?.isHalted) return false
  const paid = billing.usagePlan === 'pro' || billing.usagePlan === 'max'
  const reason = billing.haltReason ?? null
  return !(paid && (reason === null || reason === 'credits_exhausted'))
}

// Whether the org must subscribe before anything works (169, the setup
// paywall): no Pro or Max plan and no live trial. Unknown billing (still
// loading, a legacy org that 404s, the self-hosted build) never walls.
export function needsPlan(
  billing: { usagePlan: UsagePlanId; trialEndsAt?: string | null } | undefined,
  now = Date.now(),
): boolean {
  if (!billing) return false
  if (billing.usagePlan === 'pro' || billing.usagePlan === 'max') return false
  const trialEnds = billing.trialEndsAt
    ? new Date(billing.trialEndsAt).getTime()
    : Number.NaN
  return !(trialEnds > now)
}

// A picker's preset values plus the saved one, so a value set before the
// presets existed (e.g. a $25 auto top-up pack) shows and saves unchanged.
export function withSavedOption(
  presets: readonly number[],
  saved: number | null | undefined,
): number[] {
  if (saved == null || !Number.isInteger(saved) || saved < 1)
    return [...presets]
  if (presets.includes(saved)) return [...presets]
  return [...presets, saved].sort((a, b) => a - b)
}

// `?plan=` deep link → the checkout to open. Only upgrades to Max: a link
// never downgrades an org or reopens the plan it is on. An older `?plan=pro`
// link opens Max, the one plan on sale, for an org not on a paid plan.
export function deepLinkedPlanFor(
  requested: string | null,
  current: UsagePlanId,
): PaidPlanId | null {
  if (requested !== 'pro' && requested !== 'max') return null
  if (requested === 'pro' && current === 'pro') return null
  return upgradePlanFor(current)
}

const minuteNumber = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
})

export function formatMinutes(minutes: number): string {
  return `${minuteNumber.format(minutes)} min`
}

// "$12", "$2.50".
export function formatUsd(cents: number): string {
  const whole = cents % 100 === 0
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(cents / 100)
}

// Whole days left until `iso`, never negative.
export function daysUntil(iso: string, now = Date.now()): number {
  return Math.max(0, Math.ceil((new Date(iso).getTime() - now) / 86_400_000))
}

interface PillSource {
  usagePlan: UsagePlanId
  creditsRemainingCents: number
  workMinutes?: { granted: number; remaining: number } | null
  trialEndsAt?: string | null
}

// The header pill: "Trial · 412 min · 2 days left" or
// "1,240 / 2,000 min · $12 credits" (minutes left of the month's allowance).
export function billingPillText(
  b: PillSource,
  now = Date.now(),
): string | null {
  const minutes = b.workMinutes
  if (b.usagePlan === 'trial') {
    const parts = ['Trial']
    if (minutes) parts.push(formatMinutes(minutes.remaining))
    if (b.trialEndsAt) {
      const days = daysUntil(b.trialEndsAt, now)
      parts.push(`${days} ${days === 1 ? 'day' : 'days'} left`)
    }
    return parts.join(' · ')
  }
  if (b.usagePlan === 'base' || !minutes) return null
  return `${minuteNumber.format(minutes.remaining)} / ${formatMinutes(minutes.granted)} · ${formatUsd(b.creditsRemainingCents)} credits`
}

export type BillingAction = 'plans' | 'credits' | 'card'

export interface BillingNotice {
  title: string
  body: string
  actions: BillingAction[]
}

const TRIAL_HALTS: Record<string, string> = {
  trial_minutes: `You've used the trial's ${TRIAL_MINUTES} work minutes.`,
  trial_days: `Your ${TRIAL_DAYS}-day trial has ended.`,
  trial_tokens: `You've used the trial's $${TRIAL_CREDITS_USD} of model credits.`,
}

// The blocking modal shown on every page while the org is halted, worded by
// orgs.halt_reason. `firstMonth`: this org would get Max's first month at $20
// (useBillingPromo).
export function haltNotice(
  reason: string | null | undefined,
  firstMonth = false,
): BillingNotice {
  if (reason && reason in TRIAL_HALTS) {
    return {
      title: TRIAL_OVER.replace(/\.$/, ''),
      body: `${TRIAL_HALTS[reason]} Get Max for ${maxPriceText(firstMonth)} to keep your computer and automations running.`,
      actions: ['plans'],
    }
  }
  if (reason === 'credits_empty' || reason === 'credits_exhausted') {
    return {
      title: "You're out of credits",
      body: "You've used this month's work minutes and your prepaid credits. Buy credits or upgrade to keep going.",
      actions: ['credits', 'plans'],
    }
  }
  // No plan and no trial (169): a new workspace, or one whose plan ended. The
  // price comes from the promo, so only a workspace that never paid sees $20.
  if (reason === 'no_plan') {
    return {
      title: 'Subscribe to Max',
      body: `Your workspace has no plan yet. Get Max for ${maxPriceText(firstMonth)} to run your computer and automations.`,
      actions: ['plans'],
    }
  }
  if (reason === 'payment') {
    return {
      title: 'Your payment failed',
      body: "We couldn't charge your card, so work is paused. Update your card to keep going.",
      actions: ['card'],
    }
  }
  return {
    title: 'Your plan has ended',
    body: 'Work is paused. Subscribe to Max to keep going.',
    actions: ['plans'],
  }
}

// The banner shown while orgs.billing_warning is set, before any halt.
export function warningNotice(
  warning: string,
  b: {
    workMinutes?: { remaining: number } | null
    trialEndsAt?: string | null
    creditsRemainingCents: number
  },
  now = Date.now(),
): { text: string; action: BillingAction } {
  switch (warning) {
    case 'trial_minutes':
      return {
        text: `Your trial has ${formatMinutes(b.workMinutes?.remaining ?? 0)} of work left.`,
        action: 'plans',
      }
    case 'trial_days': {
      const days = b.trialEndsAt ? daysUntil(b.trialEndsAt, now) : 0
      return {
        text:
          days <= 1
            ? 'Your trial ends tomorrow.'
            : `Your trial ends in ${days} days.`,
        action: 'plans',
      }
    }
    case 'trial_tokens':
      return {
        text: "Your trial's model credits are almost used up.",
        action: 'plans',
      }
    case 'allowance_80':
      return {
        text: "You've used 80% of this month's work minutes. After that, work draws credits at $0.01/min.",
        action: 'credits',
      }
    case 'credits_low':
      return {
        text: `Your credits are running low (${formatUsd(b.creditsRemainingCents)} left).`,
        action: 'credits',
      }
    case 'payment_failed':
      return {
        text: 'Your last payment failed. Update your card to avoid a pause.',
        action: 'card',
      }
    default:
      return { text: 'Check your plan and credits.', action: 'plans' }
  }
}

export const BILLING_ACTION_LABELS: Record<BillingAction, string> = {
  plans: CHOOSE_PLAN_LABEL,
  credits: 'Buy credits',
  card: 'Update card',
}

const ACTION_SECTIONS: Record<BillingAction, string> = {
  plans: 'plans',
  credits: 'credits',
  card: 'payment',
}

// Where each action lands on the Billing page; `from` rides along so a
// checkout opened there is attributed to the prompt (billing.checkout_opened).
export function billingActionHref(
  action: BillingAction,
  from?: 'paywall' | 'warning',
): string {
  return `/billing${from ? `?from=${from}` : ''}#${ACTION_SECTIONS[action]}`
}

// Cents of usage per credit (1 credit = $1 in the Autumn catalog today).
export const CENTS_PER_CREDIT = 100

const creditNumber = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 2,
})

// Balances and allowances are shown as credits, never dollars.
export function formatCreditCount(cents: number): string {
  return creditNumber.format(cents / CENTS_PER_CREDIT)
}

export function formatCredits(cents: number): string {
  const count = formatCreditCount(cents)
  return `${count} ${count === '1' ? 'credit' : 'credits'}`
}

export type UpsellSurface =
  | 'header_pill'
  | 'warning_banner'
  | 'halt_modal'
  | 'session_composer'
  | 'post_session_card'
  | 'byok_gate'
  | 'billing_page'
  | 'billing_deeplink'
  | 'promo_banner'
  | 'promo_welcome'
  | 'ci_page'

interface UpsellProps {
  surface: UpsellSurface
  plan?: PaidPlanId
  usagePlan?: UsagePlanId
  creditsRemainingCents?: number
}

const SURFACE_KEY = 'oc.billing.upsell_surface'

export function trackUpsellShown(props: UpsellProps): void {
  posthog.capture('upsell_shown', props)
}

export function trackUpsellClicked(props: UpsellProps): void {
  posthog.capture('upsell_clicked', props)
  try {
    sessionStorage.setItem(SURFACE_KEY, props.surface)
  } catch {
    // storage unavailable (private mode); attribution is best-effort
  }
}

// The surface that sent the user to /billing, so checkout/activation can be
// attributed to it after the Stripe round trip.
export function attributedSurface(): UpsellSurface | undefined {
  try {
    return (
      (sessionStorage.getItem(SURFACE_KEY) as UpsellSurface | null) ?? undefined
    )
  } catch {
    return undefined
  }
}

export function trackCheckoutStarted(props: {
  plan?: PaidPlanId
  usagePlan?: UsagePlanId
}): void {
  metaInitiateCheckout(props.plan ?? 'unknown')
  posthog.capture('checkout_started', {
    ...props,
    surface: attributedSurface(),
  })
}

export function trackPlanActivated(props: {
  plan?: PaidPlanId
  usagePlan?: UsagePlanId
}): void {
  posthog.capture('plan_activated', { ...props, surface: attributedSurface() })
  if (props.plan) metaPurchase(props.plan)
  try {
    sessionStorage.removeItem(SURFACE_KEY)
  } catch {
    // ignore
  }
}

export function trackFirstSessionCompleted(props: {
  sessionId: string
  costCents?: number
  usagePlan?: UsagePlanId
}): void {
  posthog.capture('first_session_completed', props)
}

// Work-minute plan funnel (serverless-agents-ws 086, "Surfaces"): the same
// events the CLI and the edge send, tagged with where they were seen.
export function trackWarningShown(reason: string): void {
  posthog.capture('billing.warning_shown', { reason, surface: 'web' })
}

export function trackPaywallShown(reason: string): void {
  posthog.capture('billing.paywall_shown', { reason, surface: 'web' })
}
