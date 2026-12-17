import { describe, expect, it } from 'vitest'
import type { BillingPromo } from '@/api/schemas'
import { activeClaim, firstMonthApplies, planPricing } from '@/lib/promo'

const NOW = new Date('2026-12-12T12:00:00Z').getTime()

const firstMonth = (over: Partial<BillingPromo> = {}): BillingPromo => ({
  id: 'max_first_month',
  active: true,
  endsAt: null,
  earlyCap: 0,
  earlyLeft: 0,
  plans: {
    max: { price: 20, minutes: 25000, normalPrice: 200, normalMinutes: 25000 },
  },
  eligible: true,
  claim: null,
  ...over,
})

const bfcmClaim = (endsAt = '2027-11-30T00:00:00Z'): BillingPromo => ({
  id: 'bfcm2026',
  active: false,
  endsAt: '2026-12-01T07:59:00Z',
  earlyCap: 50,
  earlyLeft: 0,
  plans: {
    pro: { price: 10, minutes: 4000, normalPrice: 20, normalMinutes: 2000 },
    max: { price: 100, minutes: 50000, normalPrice: 200, normalMinutes: 25000 },
  },
  eligible: false,
  claim: { plan: 'pro', months: 12, endsAt },
})

const NORMAL_MAX = {
  priceUsd: 200,
  minutes: 25000,
  normalPriceUsd: null,
  normalMinutes: null,
  firstMonth: false,
}

describe('max first month', () => {
  it('applies only while active, eligible and unclaimed', () => {
    expect(firstMonthApplies(firstMonth())).toBe(true)
    expect(firstMonthApplies(undefined)).toBe(false)
    expect(firstMonthApplies(firstMonth({ active: false }))).toBe(false)
    expect(firstMonthApplies(firstMonth({ eligible: false }))).toBe(false)
    expect(
      firstMonthApplies(
        firstMonth({
          claim: { plan: 'max', months: 1, endsAt: '2027-01-12T00:00:00Z' },
        }),
      ),
    ).toBe(false)
    expect(firstMonthApplies(bfcmClaim())).toBe(false)
  })

  it('prices Max at $20 the first month, then $200', () => {
    expect(planPricing('max', firstMonth(), NOW)).toEqual({
      priceUsd: 20,
      minutes: 25000,
      normalPriceUsd: 200,
      normalMinutes: null,
      firstMonth: true,
    })
  })

  it('prices Max at $200/mo when the org may not claim it', () => {
    expect(planPricing('max', undefined, NOW)).toEqual(NORMAL_MAX)
    expect(planPricing('max', firstMonth({ eligible: false }), NOW)).toEqual(
      NORMAL_MAX,
    )
    expect(planPricing('pro', firstMonth(), NOW)).toEqual({
      priceUsd: 20,
      minutes: 2000,
      normalPriceUsd: null,
      normalMinutes: null,
      firstMonth: false,
    })
  })

  it('keeps showing a running first-month claim on Max', () => {
    const claimed = firstMonth({
      eligible: false,
      claim: { plan: 'max', months: 1, endsAt: '2027-01-12T00:00:00Z' },
    })
    expect(planPricing('max', claimed, NOW).firstMonth).toBe(true)
    expect(activeClaim(claimed, NOW)?.plan).toBe('max')
  })
})

describe('black friday claims', () => {
  it('keep their locked price on the claimed plan while they run', () => {
    expect(planPricing('pro', bfcmClaim(), NOW)).toEqual({
      priceUsd: 10,
      minutes: 4000,
      normalPriceUsd: 20,
      normalMinutes: 2000,
      firstMonth: false,
    })
    expect(planPricing('max', bfcmClaim(), NOW)).toEqual(NORMAL_MAX)
  })

  it('end when the claim does', () => {
    const ended = bfcmClaim('2026-12-01T00:00:00Z')
    expect(activeClaim(ended, NOW)).toBeNull()
    expect(planPricing('pro', ended, NOW).normalPriceUsd).toBeNull()
  })
})
