import { useContext, useEffect, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Navigate } from 'react-router-dom'
import { WorkSkeleton } from '@/components/work-skeleton'
import { EmptyState } from '@/components/empty-state'
import { AccountMenu } from '@/surface/AccountMenu'
import { AuthContext } from '@/hooks/useAuth'
import {
  computerQueryKey,
  computerSessionsQueryKey,
  getComputer,
  getComputerSessions,
} from './computer-api'
import ComputerPage from './Computer'
import { heldAbout, holdAbout } from '@/lib/held-session'
import { arrivalDecision, type Arrival } from './arrival'
import { useCreditState } from '@/hooks/useCreditState'
import { usePlanReturn } from '@/hooks/usePlanReturn'

// Sessions on the server mean this workspace is not brand-new. The skeleton
// stays up until that is known. Setup is not decided from localStorage, so a
// new device does not reopen it.
function useArrival(enabled: boolean): Arrival {
  const status = useQuery({
    queryKey: computerQueryKey,
    queryFn: getComputer,
    enabled,
    retry: false,
    refetchOnMount: 'always',
  })
  const hasComputer = Boolean(status.data?.computer)
  const sessions = useQuery({
    queryKey: computerSessionsQueryKey,
    queryFn: getComputerSessions,
    enabled: enabled && hasComputer,
    retry: false,
    refetchOnMount: 'always',
  })
  const sessionCount = sessions.data?.length ?? 0
  const user = useContext(AuthContext)?.user
  const inUse = enabled && sessions.isFetchedAfterMount && sessionCount > 0
  useEffect(() => {
    if (user && inUse) holdAbout(user, { used: true })
  }, [user, inUse])
  if (!enabled) return 'work'
  // A cached answer must not count until this visit has read it. A later
  // refetch keeps the last answer, so setup does not flash back on.
  const computerSeen = status.isFetchedAfterMount
  return arrivalDecision({
    computer: !computerSeen ? 'loading' : status.isError ? 'error' : 'ready',
    hasComputer,
    sessions:
      !hasComputer || !computerSeen
        ? 'ready'
        : !sessions.isFetchedAfterMount
          ? 'loading'
          : sessions.isError
            ? 'error'
            : 'ready',
    sessionCount,
  })
}

function SetupShell({ children }: { children: ReactNode }) {
  return (
    <div className="surface bg-background text-foreground flex min-h-dvh flex-col">
      <header className="flex h-14 shrink-0 items-center px-3">
        <AccountMenu side="bottom" />
      </header>
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-4 py-6 xl:max-w-6xl">
        {children}
      </div>
    </div>
  )
}

/**
 * Where `/` and `/getting-started` land: a brand-new workspace sees setup,
 * every other sign-in lands on work.
 */
export default function Home() {
  // The computer is behind a rollout flag (work 052); no auth, no computer.
  const user = useContext(AuthContext)?.user
  const computerEnabled = user?.computerEnabled ?? false
  // This device has already seen the server say so: straight to work, whose
  // paywall guard still sends an unpaid organization back here.
  const usedBefore = Boolean(user && heldAbout(user)?.used)
  const arrival = useArrival(computerEnabled && !usedBefore)
  // No plan and no live trial: setup until it pays, whatever else is true
  // (169). Stripe's return to setup stays on it until the plan is in.
  const credit = useCreditState()
  const planReturn = usePlanReturn()

  if (!computerEnabled)
    return (
      <SetupShell>
        <EmptyState
          title="Your computer isn't available for this organization yet"
          description="Switch to another organization from the menu above."
        />
      </SetupShell>
    )
  if (usedBefore && !credit.settled && !planReturn.pending)
    return <Navigate to="/computer/work" replace />
  if (!credit.settled) return <WorkSkeleton wait="home" />
  if (credit.needsPlan || planReturn.pending)
    return (
      <SetupShell>
        <ComputerPage />
      </SetupShell>
    )
  if (arrival === 'loading') return <WorkSkeleton wait="home" />
  if (arrival === 'onboarding')
    return (
      <SetupShell>
        <ComputerPage />
      </SetupShell>
    )
  return <Navigate to="/computer/work" replace />
}
