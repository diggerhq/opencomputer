import { useQuery } from '@tanstack/react-query'
import { getAutumnBilling } from '@/api/client'
import type { AutumnBilling } from '@/api/schemas'
import {
  haltBlocksAgents,
  needsPlan,
  upgradePlanFor,
  type UpgradePlanId,
  type UsagePlanId,
} from '@/lib/billing-onramp'
import { SELFHOST } from '@/lib/selfhost'

export interface CreditState {
  billing: AutumnBilling | undefined
  usagePlan: UsagePlanId | undefined
  creditsRemainingCents: number | undefined
  isHalted: boolean
  // Halted orgs can't start agent sessions until they pay (serverless-agents-ws
  // 086), except a paid org on the old credit rule, which keeps the fallback
  // model (see haltBlocksAgents).
  sessionsBlocked: boolean
  // orgs.halt_reason while halted, and orgs.billing_warning before that.
  haltReason: string | null
  warning: string | null
  // The plan to prompt for: Max for everyone not on it; null on Max.
  upgradePlan: UpgradePlanId | null
  // Billing has answered (or failed, or there is none to ask for): what
  // depends on the paywall can decide without flashing.
  settled: boolean
  // No Pro or Max plan and no live trial: the setup paywall (169).
  needsPlan: boolean
}

// Shares the same 30s poll as useHalted and the app shell via the
// 'autumn-billing' key.
export function useCreditState(): CreditState {
  const { data, isPending, isFetched } = useQuery({
    queryKey: ['autumn-billing'],
    queryFn: getAutumnBilling,
    // The self-hosted build has no billing: never halted, nothing to poll.
    enabled: !SELFHOST,
    retry: false,
    refetchInterval: (q) => (q.state.error ? false : 30_000),
  })
  const usagePlan = data?.usagePlan
  const isHalted = data?.isHalted ?? false
  return {
    billing: data,
    usagePlan,
    creditsRemainingCents: data?.creditsRemainingCents,
    isHalted,
    sessionsBlocked: haltBlocksAgents(data),
    haltReason: isHalted ? (data?.haltReason ?? null) : null,
    warning: isHalted ? null : (data?.warning ?? null),
    upgradePlan: upgradePlanFor(usagePlan ?? 'trial'),
    // Once answered it stays settled: a failed read (a legacy org's 404) is
    // retried whenever another reader mounts, which puts it back to pending.
    settled: SELFHOST || !isPending || isFetched,
    needsPlan: !SELFHOST && needsPlan(data),
  }
}
