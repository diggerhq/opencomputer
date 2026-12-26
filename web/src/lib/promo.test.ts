import { describe, expect, it } from 'vitest'
import type { BillingPromo } from '@/api/schemas'
import { firstMonthApplies } from '@/lib/promo'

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
})
