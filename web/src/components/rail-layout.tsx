import { Suspense } from 'react'
import { Link, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '@/hooks/useAuth'
import { ErrorBoundary } from '@/components/error-boundary'
import { BillingWarningBanner, HaltModal } from '@/components/billing-surfaces'
import { AccountMenu } from '@/surface/AccountMenu'
import { cn } from '@/lib/utils'

// The flat icon rail every page but projects and the onboarding opens in
// (automations, secrets, settings…), so nothing leads back to the old shell.
// The computer's sessions are the work surface (/computer/work), its own
// full-screen route.
export default function RailLayout() {
  const { user } = useAuth()
  const { pathname } = useLocation()
  return (
    <div className="bg-background text-foreground flex h-dvh overflow-hidden">
      <Rail />
      <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        <div className="sticky top-0 z-chrome">
          <BillingWarningBanner />
        </div>
        <HaltModal />
        <ErrorBoundary key={`${user?.orgId ?? ''}:${pathname}`}>
          <Suspense fallback={null}>
            <div
              className={cn(
                'mx-auto flex w-full flex-1 flex-col px-8 py-8 lg:px-12',
                pathname.startsWith('/projects/') ||
                  pathname.startsWith('/managed-agents/')
                  ? 'max-w-[1600px]'
                  : 'max-w-7xl',
              )}
            >
              <Outlet />
            </div>
          </Suspense>
        </ErrorBoundary>
      </main>
    </div>
  )
}

function Rail() {
  const { user } = useAuth()
  return (
    <nav className="bg-sidebar border-sidebar-border flex w-16 shrink-0 flex-col items-center border-r py-3">
      <Link
        to={user?.computerEnabled ? '/computer/work' : '/automations'}
        aria-label="Work"
        className="flex size-11 items-center justify-center"
      >
        <OpenComputerMark className="size-8" />
      </Link>
      <div className="flex-1" />
      <AccountMenu compact side="right" />
    </nav>
  )
}

// The landing page's mark (opencomputer.dev favicon): a stressed serif O on
// a paper tile, redrawn as vectors so it stays sharp at any size.
function OpenComputerMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      className={className}
      role="img"
      aria-label="OpenComputer"
    >
      <rect
        x="0.75"
        y="0.75"
        width="30.5"
        height="30.5"
        rx="7"
        fill="#FAF8F5"
        stroke="#161513"
        strokeOpacity="0.12"
        strokeWidth="1.5"
      />
      <path
        fillRule="evenodd"
        fill="#161513"
        d="M16 5.7c-5.3 0-9.4 4.6-9.4 10.3S10.7 26.3 16 26.3s9.4-4.6 9.4-10.3S21.3 5.7 16 5.7Zm0 1c-2.6 0-4.2 4.1-4.2 9.3s1.6 9.3 4.2 9.3 4.2-4.1 4.2-9.3S18.6 6.7 16 6.7Z"
      />
    </svg>
  )
}
