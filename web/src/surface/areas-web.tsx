import { useEffect, useState } from 'react'
import { WorkSkeleton } from '@/components/work-skeleton'
import { AreasSurface } from './AreasSurface'
import type { DemoState } from './areas-demo'
import type { AreasSource } from './store/areas-source'

// The view of areas and work as a route of the dashboard (design 025 section
// 5; work 171 section 6.3.6). Today it has one source: recorded rows, in
// development and in a preview build. `?state=offline|outdated|empty|loading`
// shows the states every screen handles. A production build has no source
// for it yet and says so; today's view at /computer/work is untouched.

const BASE = '/computer/areas'
const DEMO_ALLOWED = import.meta.env.DEV || import.meta.env.VITE_PREVIEW === '1'
const STATES: DemoState[] = ['offline', 'outdated', 'empty', 'loading']

export default function AreasWeb() {
  const [source, setSource] = useState<AreasSource | null>(null)
  useEffect(() => {
    if (!DEMO_ALLOWED) return
    let gone = false
    const asked = new URLSearchParams(location.search).get('state') as DemoState
    void import('./areas-demo').then(({ demoAreas }) => {
      if (!gone) setSource(demoAreas({ state: STATES.includes(asked) ? asked : null }))
    })
    return () => {
      gone = true
    }
  }, [])
  if (!DEMO_ALLOWED)
    return (
      <div className="surface bg-background text-foreground fixed inset-0 flex flex-col items-center justify-center gap-3 text-sm">
        <p>This view is not available yet.</p>
        <a className="underline underline-offset-3" href="/computer/work">
          Open your work
        </a>
      </div>
    )
  if (!source) return <WorkSkeleton />
  return <AreasSurface source={source} base={BASE} />
}
