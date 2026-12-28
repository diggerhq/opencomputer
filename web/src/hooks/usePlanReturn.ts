import { useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { getAutumnBilling } from '@/api/client'
import {
  PLAN_NAMES,
  trackPlanActivated,
  type PaidPlanId,
} from '@/lib/billing-onramp'
import { SELFHOST } from '@/lib/selfhost'

/**
 * Stripe's return to setup (`/?usage-plan=max`, a checkout opened from the pay
 * step): the plan it paid for until billing shows it, polled fast meanwhile on
 * the shared 'autumn-billing' key. Once the plan is in, it says so once and
 * drops the parameter; `pending` stays true until the parameter is gone, so a
 * caller can hold off navigating away with it.
 */
export function usePlanReturn(): {
  plan: PaidPlanId | null
  pending: boolean
} {
  const [searchParams, setSearchParams] = useSearchParams()
  const param = searchParams.get('usage-plan')
  const plan = param === 'pro' || param === 'max' ? param : null
  const { data } = useQuery({
    queryKey: ['autumn-billing'],
    queryFn: getAutumnBilling,
    enabled: !SELFHOST && plan != null,
    retry: false,
    refetchInterval: (q) => (q.state.error ? false : 1_500),
  })
  const activated = plan != null && data?.usagePlan === plan
  const toasted = useRef(false)
  useEffect(() => {
    if (!plan || !activated) return
    if (!toasted.current) {
      toasted.current = true
      toast.success(`${PLAN_NAMES[plan]} plan activated`, {
        description: 'Your work minutes are ready to use.',
      })
      trackPlanActivated({ plan })
    }
    const next = new URLSearchParams(searchParams)
    next.delete('usage-plan')
    next.delete('promo')
    setSearchParams(next, { replace: true })
  }, [activated, plan, searchParams, setSearchParams])
  return { plan, pending: plan != null }
}
