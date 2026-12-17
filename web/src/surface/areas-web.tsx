import { useEffect, useState } from 'react'
import { WorkSkeleton } from '@/components/work-skeleton'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/hooks/useAuth'
import { AreasSurface } from './AreasSurface'
import type { DemoState } from './areas-demo'
import type { LiveAreas } from './areas-live'
import type { AreasSource } from './store/areas-source'

// The view of areas and work as a route of the dashboard (design 025 section
// 5; work 171 section 6.3.6), inside its auth gate. It reads the Computer API
// as the signed-in person (areas-live.ts). A preview build, and development
// with `?fake`, show recorded rows instead (areas-demo.ts), where
// `?state=offline|outdated|empty|loading` shows the states every screen
// handles. Today's view at /computer/work is untouched.

const BASE = '/computer/areas'
// The Computer API takes the dashboard's cookie; Live is `${API}/live` (as web.tsx).
const API = '/api/managed-agents/computer'
const STATES: DemoState[] = ['offline', 'outdated', 'empty', 'loading']

const demoAsked = () => {
  if (import.meta.env.VITE_PREVIEW === '1') return true
  const q = new URLSearchParams(location.search)
  return import.meta.env.DEV && (q.has('fake') || q.has('state'))
}

function login(): Promise<never> {
  const returnTo = location.pathname + location.search
  location.replace(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`)
  return new Promise(() => {})
}

async function makeLive(email?: string): Promise<LiveAreas> {
  // The principal as the server names it: every feed frame carries it.
  const feed = await fetch(`${API}/feed?kinds=pref`, { credentials: 'include' })
  if (feed.status === 401) return login()
  if (!feed.ok) throw new Error(`feed ${feed.status}`)
  const { org, subject } = (await feed.json()) as { org: string; subject: string }
  const [{ webHost }, { liveAreas }, { idbStorage }] = await Promise.all([import('./host-web'), import('./areas-live'), import('./store/idb')])
  const host = webHost({
    principal: { org, subject },
    name: email?.split('@')[0],
    api: API,
    base: BASE,
    signedOut: () => void login(),
    billing: '/billing',
  })
  return liveAreas({ host, storage: idbStorage(host.principal) })
}

function DemoAreas() {
  const [source, setSource] = useState<AreasSource | null>(null)
  useEffect(() => {
    let gone = false
    const asked = new URLSearchParams(location.search).get('state') as DemoState
    void import('./areas-demo').then(({ demoAreas }) => {
      if (!gone) setSource(demoAreas({ state: STATES.includes(asked) ? asked : null }))
    })
    return () => {
      gone = true
    }
  }, [])
  if (!source) return <WorkSkeleton />
  return <AreasSurface source={source} base={BASE} />
}

function LiveAreasRoute() {
  const { user } = useAuth()
  const org = user?.orgId
  const email = user?.email
  const signedIn = !!user
  // One source per org, made again when the org changes or after "Try again".
  const [made, setMade] = useState<{ source: LiveAreas | null; failed: boolean; org: string | undefined }>({ source: null, failed: false, org })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!signedIn) return
    let gone = false
    let source: LiveAreas | null = null
    makeLive(email).then(
      (s) => {
        if (gone) return s.close()
        source = s
        setMade({ source: s, failed: false, org })
      },
      () => {
        if (!gone) setMade({ source: null, failed: true, org })
      },
    )
    return () => {
      gone = true
      source?.close()
    }
  }, [signedIn, org, email, attempt])
  const now = made.org === org ? made : { source: null, failed: false }
  if (now.source) return <AreasSurface key={org} source={now.source} base={BASE} />
  if (!now.failed) return <WorkSkeleton />
  return (
    <div className="surface bg-background text-foreground fixed inset-0 flex flex-col items-center justify-center gap-3 text-sm">
      <p>Could not reach your computer.</p>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setMade({ source: null, failed: false, org })
          setAttempt((n) => n + 1)
        }}
      >
        Try again
      </Button>
    </div>
  )
}

export default function AreasWeb() {
  const [demo] = useState(demoAsked)
  return demo ? <DemoAreas /> : <LiveAreasRoute />
}
