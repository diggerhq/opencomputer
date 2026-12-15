import { describe, expect, it } from 'vitest'
import {
  PLAN_NAMES,
  TRIAL_PAYWALL,
  billingActionHref,
  billingPillText,
  deepLinkedPlanFor,
  formatCredits,
  haltBlocksAgents,
  haltNotice,
  maxPriceText,
  maxUpgradeLabel,
  needsPlan,
  planChangeTiming,
  planPriceLabel,
  upgradeHref,
  upgradePlanFor,
  warningNotice,
  withSavedOption,
} from '@/lib/billing-onramp'

const NOW = new Date('2026-06-26T12:00:00Z').getTime()
const inDays = (days: number) => new Date(NOW + days * 86_400_000).toISOString()

describe('billing on-ramp plans', () => {
  it('names the trial and the $20 / $200 plans', () => {
    expect(PLAN_NAMES).toEqual({
      trial: 'Trial',
      base: 'Free',
      pro: 'Pro',
      max: 'Max',
    })
    expect(planPriceLabel('pro')).toBe('Pro ($20/mo)')
    expect(planPriceLabel('max')).toBe('Max ($200/mo)')
    expect(upgradeHref()).toBe('/billing#plans')
    expect(upgradeHref('pro')).toBe('/billing?plan=pro')
    expect(billingActionHref('card', 'warning')).toBe(
      '/billing?from=warning#payment',
    )
    expect(billingActionHref('credits')).toBe('/billing#credits')
  })

  it('sells Max to everyone not on it', () => {
    expect(upgradePlanFor('trial')).toBe('max')
    expect(upgradePlanFor('base')).toBe('max')
    expect(upgradePlanFor('pro')).toBe('max')
    expect(upgradePlanFor('max')).toBeNull()
  })

  it('upgrades now and moves $200 to $20 at the end of the period', () => {
    expect(planChangeTiming('trial', 'pro')).toBe('now')
    expect(planChangeTiming('pro', 'max')).toBe('now')
    expect(planChangeTiming('max', 'pro')).toBe('period_end')
  })

  it('opens the linked checkout for upgrades only', () => {
    expect(deepLinkedPlanFor('pro', 'trial')).toBe('max')
    expect(deepLinkedPlanFor('max', 'trial')).toBe('max')
    expect(deepLinkedPlanFor('max', 'pro')).toBe('max')
    expect(deepLinkedPlanFor('pro', 'pro')).toBeNull()
    expect(deepLinkedPlanFor('pro', 'max')).toBeNull()
    expect(deepLinkedPlanFor(null, 'trial')).toBeNull()
    expect(deepLinkedPlanFor('top_up', 'trial')).toBeNull()
  })

  it('offers Max in the paywall', () => {
    expect(TRIAL_PAYWALL).toBe(
      'Your free trial is over. Get Max for $20 the first month, then $200/mo, to keep going.',
    )
  })

  it('quotes the first month only when the org gets it', () => {
    expect(maxPriceText(true)).toBe('$20 the first month, then $200/mo')
    expect(maxPriceText(false)).toBe('$200/mo')
    expect(maxUpgradeLabel(true)).toBe(
      'Upgrade to Max — $20 the first month, then $200/mo',
    )
    expect(maxUpgradeLabel(false)).toBe('Upgrade to Max ($200/mo)')
  })
})

describe('billingPillText', () => {
  it('shows the trial minutes and days left', () => {
    expect(
      billingPillText(
        {
          usagePlan: 'trial',
          creditsRemainingCents: 1_000,
          workMinutes: { granted: 600, remaining: 412 },
          trialEndsAt: inDays(4.5),
        },
        NOW,
      ),
    ).toBe('Trial · 412 min · 5 days left')
  })

  it('shows minutes left of the allowance and credits on a paid plan', () => {
    expect(
      billingPillText({
        usagePlan: 'pro',
        creditsRemainingCents: 1_200,
        workMinutes: { granted: 2_000, remaining: 1_240 },
      }),
    ).toBe('1,240 / 2,000 min · 12 credits')
  })

  it('shows nothing for the old free tier', () => {
    expect(
      billingPillText({ usagePlan: 'base', creditsRemainingCents: 500 }),
    ).toBeNull()
  })
})

describe('haltNotice', () => {
  it.each([
    ['trial_minutes', ['plans']],
    ['trial_days', ['plans']],
    ['trial_tokens', ['plans']],
    ['credits_empty', ['credits', 'plans']],
    ['credits_exhausted', ['credits', 'plans']],
    ['payment', ['card']],
    ['lapsed', ['plans']],
    ['no_plan', ['plans']],
    [null, ['plans']],
  ])('offers the way out of %s', (reason, actions) => {
    expect(haltNotice(reason).actions).toEqual(actions)
  })

  it('words the trial halts as the end of the trial', () => {
    const notice = haltNotice('trial_days')
    expect(notice.title).toBe('Your free trial is over')
    expect(notice.body).toContain('3-day trial has ended')
    expect(notice.body).toContain('Max for $200/mo')
    expect(haltNotice('trial_days', true).body).toContain(
      'Max for $20 the first month, then $200/mo',
    )
    expect(haltNotice('lapsed', true).body).not.toContain('$20')
  })

  it('offers Max to a workspace with no plan, at $20 only when it never paid (169)', () => {
    const notice = haltNotice('no_plan', true)
    expect(notice.title).toBe('Subscribe to Max')
    expect(notice.body).toContain('no plan yet')
    expect(notice.body).toContain('Max for $20 the first month, then $200/mo')
    expect(haltNotice('no_plan', false).body).toContain('Max for $200/mo')
    expect(haltNotice('no_plan', false).body).not.toContain('first month')
  })
})

describe('haltBlocksAgents', () => {
  const halted = (
    usagePlan: 'trial' | 'base' | 'pro' | 'max',
    haltReason: string | null,
  ) => ({ isHalted: true, usagePlan, haltReason })

  it('lets a paid org on the old credit rule keep its fallback model', () => {
    expect(haltBlocksAgents(halted('pro', 'credits_exhausted'))).toBe(false)
    expect(haltBlocksAgents(halted('max', null))).toBe(false)
  })

  it('blocks every work-minute halt and every unpaid halt', () => {
    expect(haltBlocksAgents(halted('pro', 'credits_empty'))).toBe(true)
    expect(haltBlocksAgents(halted('max', 'payment'))).toBe(true)
    expect(haltBlocksAgents(halted('pro', 'lapsed'))).toBe(true)
    expect(haltBlocksAgents(halted('trial', 'trial_minutes'))).toBe(true)
    expect(haltBlocksAgents(halted('base', 'credits_exhausted'))).toBe(true)
  })

  it('is false when not halted or not loaded', () => {
    expect(haltBlocksAgents(undefined)).toBe(false)
    expect(
      haltBlocksAgents({
        isHalted: false,
        usagePlan: 'trial',
        haltReason: null,
      }),
    ).toBe(false)
  })
})

describe('withSavedOption', () => {
  it('keeps a saved value outside the presets selectable', () => {
    expect(withSavedOption([10, 50, 200], 25)).toEqual([10, 25, 50, 200])
    expect(withSavedOption([1, 2, 3, 5, 10], 4)).toEqual([1, 2, 3, 4, 5, 10])
  })

  it('leaves the presets alone otherwise', () => {
    expect(withSavedOption([10, 50, 200], 50)).toEqual([10, 50, 200])
    expect(withSavedOption([10, 50, 200], undefined)).toEqual([10, 50, 200])
    expect(withSavedOption([10, 50, 200], 0)).toEqual([10, 50, 200])
  })
})

describe('warningNotice', () => {
  const billing = {
    creditsRemainingCents: 250,
    workMinutes: { remaining: 45 },
    trialEndsAt: inDays(2),
  }

  it.each([
    ['trial_minutes', 'Your trial has 45 min of work left.', 'plans'],
    ['trial_days', 'Your trial ends in 2 days.', 'plans'],
    [
      'credits_low',
      'Your credits are running low (2.5 credits left).',
      'credits',
    ],
    [
      'payment_failed',
      'Your last payment failed. Update your card to avoid a pause.',
      'card',
    ],
  ])('words %s', (warning, text, action) => {
    expect(warningNotice(warning, billing, NOW)).toEqual({ text, action })
  })
})

describe('formatCredits', () => {
  it('shows balances as credits, never dollars', () => {
    expect(formatCredits(229)).toBe('2.29 credits')
    expect(formatCredits(200_000)).toBe('2,000 credits')
    expect(formatCredits(100)).toBe('1 credit')
    expect(formatCredits(0)).toBe('0 credits')
  })
})

describe('needsPlan (169)', () => {
  it('walls an org with no plan and no live trial', () => {
    expect(needsPlan({ usagePlan: 'base', trialEndsAt: null }, NOW)).toBe(true)
    expect(needsPlan({ usagePlan: 'base' }, NOW)).toBe(true)
    expect(
      needsPlan({ usagePlan: 'trial', trialEndsAt: inDays(-1) }, NOW),
    ).toBe(true)
    expect(needsPlan({ usagePlan: 'base', trialEndsAt: inDays(-1) }, NOW)).toBe(
      true,
    )
  })

  it('lets a paid org, a live trial and unknown billing through', () => {
    expect(needsPlan({ usagePlan: 'max', trialEndsAt: null }, NOW)).toBe(false)
    expect(needsPlan({ usagePlan: 'pro', trialEndsAt: inDays(-30) }, NOW)).toBe(
      false,
    )
    expect(needsPlan({ usagePlan: 'trial', trialEndsAt: inDays(1) }, NOW)).toBe(
      false,
    )
    expect(needsPlan(undefined, NOW)).toBe(false)
  })
})
