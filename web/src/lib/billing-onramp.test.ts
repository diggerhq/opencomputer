import { describe, expect, it } from 'vitest'
import {
  deepLinkedPlanFor,
  haltBlocksAgents,
  needsPlan,
} from '@/lib/billing-onramp'

const NOW = new Date('2026-06-26T12:00:00Z').getTime()
const inDays = (days: number) => new Date(NOW + days * 86_400_000).toISOString()

describe('billing on-ramp plans', () => {

  it('opens the linked checkout for upgrades only', () => {
    expect(deepLinkedPlanFor('pro', 'trial')).toBe('max')
    expect(deepLinkedPlanFor('max', 'trial')).toBe('max')
    expect(deepLinkedPlanFor('max', 'pro')).toBe('max')
    expect(deepLinkedPlanFor('pro', 'pro')).toBeNull()
    expect(deepLinkedPlanFor('pro', 'max')).toBeNull()
    expect(deepLinkedPlanFor(null, 'trial')).toBeNull()
    expect(deepLinkedPlanFor('top_up', 'trial')).toBeNull()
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
