import { useEffect, useState, type ComponentType } from 'react'
import { WorkSkeleton } from '@/components/work-skeleton'
import { loadWork } from './boot'

// The work page, loaded without `lazy` and Suspense: React keeps a Suspense
// fallback up for 300 ms once it has shown it, however soon the code is there
// (FALLBACK_THROTTLE_MS), and that was most of a warm open's wait (work 178).

let loaded: ComponentType | null = null

export default function Work() {
  const [View, setView] = useState<ComponentType | null>(() => loaded)
  useEffect(() => {
    if (View) return
    let on = true
    loadWork().then(
      (m) => {
        loaded = m.default
        if (on) setView(() => m.default)
      },
      (error: unknown) => {
        // Thrown in render, so the page's error boundary has it.
        if (on)
          setView(() => {
            throw error
          })
      },
    )
    return () => {
      on = false
    }
  }, [View])
  return View ? <View /> : <WorkSkeleton wait="chunk" />
}
