import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useSyncExternalStore } from 'react'
import { BillingWarningBanner, HaltModal } from '@/components/billing-surfaces'
import { WorkSkeleton } from '@/components/work-skeleton'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/hooks/useAuth'
import { UI_PARAM } from '@/work-ui'
import { AccountMenu } from './AccountMenu'
import type { Host } from './host'
import { Surface } from './Surface'
import { isInspect, ROUTE_EVENT } from './inspect/route'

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

const BASE = '/computer/work'
// The Computer API takes the dashboard's cookie (spec 37); Live is `${API}/live`.
const API = '/api/managed-agents/computer'

function login(): Promise<never> {
  const returnTo = location.pathname + location.search
  location.replace(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`)
  return new Promise(() => {})
}

const FAKE_ALLOWED = import.meta.env.DEV || import.meta.env.VITE_PREVIEW === '1'

async function makeHost(fake: string | null, email?: string): Promise<Host> {
  if (FAKE_ALLOWED && (fake !== null || import.meta.env.VITE_PREVIEW === '1')) {
    const { demoHost } = await import('./host-demo')
    return demoHost({ base: BASE, empty: fake === 'empty' })
  }
  // The principal as the server names it (`usr_…`, not the dashboard's user
  // id): every feed frame carries it, and the client drops frames that differ.
  const feed = await fetch(`${API}/feed?kinds=pref&things=1`, { credentials: 'include' })
  if (feed.status === 401) return login()
  if (!feed.ok) throw new Error(`feed ${feed.status}`)
  const { org, subject } = (await feed.json()) as {
    org: string
    subject: string
  }
  const { webHost } = await import('./host-web')
  return webHost({
    principal: { org, subject },
    name: email?.split('@')[0],
    api: API,
    base: BASE,
    signedOut: () => void login(),
    billing: '/billing',
  })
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
    queryFn: () => makeHost(fake, user?.email),
    enabled: !!user,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  if (host && inspect)
    return (
      <Suspense fallback={<WorkSkeleton />}>
        <Inspect host={host} base={BASE} />
      </Suspense>
    )
  if (host)
    return (
      <Surface
        host={host}
        me={
          <>
            <AccountMenu />
            {/* The way back while both apps exist (src/work-ui.ts): a full load, which sets the pref. */}
            <a
              href={`${BASE}?${UI_PARAM}=tracks`}
              className="text-faint hover:text-foreground focus-visible:focus-ring shrink-0 rounded-sm px-1.5 text-xs whitespace-nowrap underline-offset-2 hover:underline"
              data-nav="old-app"
            >
              Old app
            </a>
          </>
        }
        banner={
          <>
            <BillingWarningBanner />
            <HaltModal />
          </>
        }
      />
    )
  if (!isError) return <WorkSkeleton />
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
