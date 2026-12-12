import { useQuery } from '@tanstack/react-query'
import { getBillingPromo } from '@/api/client'
import type { BillingPromo } from '@/api/schemas'
import { billingOnrampV2Enabled, type PaidPlanId } from '@/lib/billing-onramp'
import { firstMonthApplies, planPricing } from '@/lib/promo'
import { SELFHOST } from '@/lib/selfhost'

export interface BillingPromoState {
  promo: BillingPromo | undefined
  // Settled (loaded or failed), so a price shown now won't flip a moment later.
  settled: boolean
  // A Max checkout opened now gets the first month at $20 (the edge applies
  // it on its own).
  firstMonth: boolean
  pricing: (plan: PaidPlanId) => ReturnType<typeof planPricing>
}

// The org's plan offer, shared by every price on screen. Any failure (no
// endpoint yet, a shape mismatch) leaves `promo` undefined, which is catalog
// pricing.
export function useBillingPromo(): BillingPromoState {
  const enabled = !SELFHOST && billingOnrampV2Enabled
  const { data, isPending } = useQuery({
    queryKey: ['billing-promo'],
    queryFn: getBillingPromo,
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchInterval: (q) => (q.state.error ? false : 60_000),
  })
  return {
    promo: data,
    settled: !enabled || !isPending,
    firstMonth: firstMonthApplies(data),
    pricing: (plan) => planPricing(plan, data),
  }
}
