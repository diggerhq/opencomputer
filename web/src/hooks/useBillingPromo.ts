import { useQuery } from '@tanstack/react-query'
import { getBillingPromo } from '@/api/client'
import { BillingPromoSchema, type BillingPromo } from '@/api/schemas'
import { billingOnrampV2Enabled, type PaidPlanId } from '@/lib/billing-onramp'
import { BFCM_PROMO_ID, planPricing, promoApplies } from '@/lib/promo'
import { SELFHOST } from '@/lib/selfhost'

export interface BillingPromoState {
  promo: BillingPromo | undefined
  // Settled (loaded or failed), so a price shown now won't flip a moment later.
  settled: boolean
  // A plan checkout opened now would claim the deal.
  applies: boolean
  pricing: (plan: PaidPlanId) => ReturnType<typeof planPricing>
  // The promo id to send with a plan checkout, when it applies.
  checkoutPromo: string | undefined
}

// The org's view of the current deal, shared by every price on screen and the
// checkout call. Any failure (no endpoint yet, 404 once the deal is gone, a
// shape mismatch) leaves `promo` undefined, which is normal pricing.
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
  // Only the Black Friday deal has surfaces here yet; any other offer (the
  // Max first month, which the edge applies to a Max checkout on its own) is
  // normal pricing until the dashboard sells it (169 step 2).
  const parsed =
    data?.id === BFCM_PROMO_ID ? BillingPromoSchema.safeParse(data) : null
  const promo = parsed?.success ? parsed.data : undefined
  const applies = promoApplies(promo)
  return {
    promo,
    settled: !enabled || !isPending,
    applies,
    pricing: (plan) => planPricing(plan, promo),
    checkoutPromo: applies ? promo?.id : undefined,
  }
}
