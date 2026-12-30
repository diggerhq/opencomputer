import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useSyncExternalStore } from 'react'
import { BillingWarningBanner, HaltModal } from '@/components/billing-surfaces'
import { WorkSkeleton } from '@/components/work-skeleton'
import { Button } from '@/components/ui/button'
import { getOrgMembers } from '@/api/client'
import { useAuth, type AuthUser } from '@/hooks/useAuth'
import { appStarted } from '@/from-device/page'
import { sendPageLoad } from '@/lib/page-load'
import { AccountMenu } from './AccountMenu'
import type { Host } from './host'
import { Surface } from './Surface'
import { isInspect, ROUTE_EVENT } from './inspect/route'
import { API, BASE, loadHost, login, principalOf } from './boot'

// Inspect (work 026, 4.4): every thread, raw, its own page and its own chunk.
const Inspect = lazy(() => import('./inspect/Inspect'))

// Whether the address is Inspect's: the browser's moves and the page's own.
function subscribeRoute(cb: () => void) {
  addEventListener('popstate', cb)
  addEventListener(ROUTE_EVENT, cb)
  return () => {
    removeEventListener('popstate', cb)
    removeEventListener(ROUTE_EVENT, cb)
  }
}
const inInspect = () => isInspect(BASE, location.pathname)

// The web tab (spec 25): a lazy route of the dashboard, inside its auth gate,
// that owns the whole page. In development and previews, `?fake` shows it
// over recorded data instead of the API (host-demo.ts), to look at; a
// production build has none.

const FAKE_ALLOWED = import.meta.env.DEV || import.meta.env.VITE_PREVIEW === '1'

const orgNameOf = (user: AuthUser) => user.orgs?.find((o) => o.isActive)?.name

// Members by the id the computer API knows them by.
async function people(user: AuthUser) {
  try {
    const members = await getOrgMembers()
    const role = members.find((m) => m.id === user.id || m.email === user.email)?.role
    return {
      admin: role === 'owner' || role === 'admin',
      org: orgNameOf(user) ?? 'your organization',
      members: members.flatMap((m) => (m.memberId ? [{ id: m.memberId, name: m.name || m.email }] : [])),
    }
  } catch {
    return null
  }
}

async function makeHost(fake: string | null, user: AuthUser): Promise<Host> {
  if (FAKE_ALLOWED && (fake !== null || import.meta.env.VITE_PREVIEW === '1')) {
    const { demoHost } = await import('./host-demo')
    return demoHost({
      base: BASE,
      empty: fake === 'empty',
      schedules: fake === 'schedules',
      bots: fake === 'bot' || fake === 'published' ? fake : undefined,
      long: fake === 'long' || fake === 'tools' ? fake : undefined,
    })
  }
  const [principal, { webHost }] = await Promise.all([
    principalOf(user),
    loadHost(),
  ])
  const host = webHost({
    principal,
    name: user.email.split('@')[0],
    orgName: orgNameOf(user),
    api: API,
    base: BASE,
    signedOut: () => void login(),
    billing: '/billing',
    connections: '/managed-agents/connections',
    people: () => people(user),
  })
  sendPageLoad((path, init) => host.api.fetch(path, init))
  return host
}

export default function WebSurface() {
  const { user } = useAuth()
  const fake = new URLSearchParams(location.search).get('fake')
  const inspect = useSyncExternalStore(subscribeRoute, inInspect)
  // One host per org: switching org clears the query cache (useAuth), so the
  // surface is made again for the new principal. Never refetched otherwise.
  const {
    data: host,
    isError,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['surface-host', user?.orgId, fake],
    queryFn: () => makeHost(fake, user!),
    enabled: !!user,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  // After what it draws has drawn: a page that throws has not started.
  useEffect(() => {
    if (host) appStarted()
  }, [host])
  if (host && inspect)
    return (
      <Suspense fallback={<WorkSkeleton wait="chunk" />}>
        <Inspect host={host} base={BASE} />
      </Suspense>
    )
  if (host)
    return (
      <Surface
        host={host}
        me={<AccountMenu />}
        banner={
          <>
            <BillingWarningBanner />
            <HaltModal />
          </>
        }
      />
    )
  if (!isError) return <WorkSkeleton wait="host" />
  return (
    <div className="surface bg-background text-foreground fixed inset-0 flex flex-col items-center justify-center gap-3 text-sm">
      <p>Could not reach your computer.</p>
      <Button
        size="sm"
        variant="outline"
        disabled={isFetching}
        onClick={() => void refetch()}
      >
        Try again
      </Button>
    </div>
  )
}
