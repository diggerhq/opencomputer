import { useLayoutEffect } from 'react'
import { mark, openedAt, type Painted, type Wait } from '@/lib/page-load'

// What the page notes of its own loading, as elements that draw nothing.

/** Drawn beside a thing, notes when it is painted. */
export function PaintMark({ of, session }: { of: Painted; session?: string }) {
  useLayoutEffect(() => {
    if (session && !openedAt(session)) return
    const frame = requestAnimationFrame(() => mark({ mark: 'painted', on: of }))
    return () => cancelAnimationFrame(frame)
  }, [of, session])
  return null
}

/** Drawn inside a placeholder, notes when it comes and goes. */
export function WaitMark({ on }: { on: Wait }) {
  useLayoutEffect(() => {
    mark({ mark: 'waiting', on })
    return () => mark({ mark: 'waited', on })
  }, [on])
  return null
}
