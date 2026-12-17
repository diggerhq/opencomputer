import { createContext, useContext, useEffect, useState } from 'react'
import { useStore } from 'zustand'
import type { Areas, AreasState } from './store/areas-store'
import { areaOfLocation } from './store/location'

// How the components of the view of areas and work read its store: selectors,
// never a fetch, as the components of today's view read theirs (hooks.ts).

export const AreasContext = createContext<Areas | null>(null)

export function useAreas(): Areas {
  const a = useContext(AreasContext)
  if (!a) throw new Error('no areas store')
  return a
}

export function useA<T>(select: (s: AreasState) => T): T {
  return useStore(useAreas().store, select)
}

// The area the screen is about: the location's (focus on work and the
// in-depth view filtered to work or an area name it too), else the one last open.
export const openAreaOf = (s: AreasState): string | null => {
  const loc = s.loc
  const work = loc.screen === 'focus' && 'work' in loc ? loc.work : loc.screen === 'sessions' ? loc.filter.work : undefined
  const named = (work ? s.rows.work.get(work)?.areaId : undefined) ?? (loc.screen === 'sessions' ? loc.filter.area : undefined)
  const id = areaOfLocation(loc) ?? named ?? s.lastArea ?? s.order[0] ?? null
  return id && s.rows.area.has(id) ? id : (s.order[0] ?? null)
}
export const useOpenArea = (): string | null => useA(openAreaOf)

// The time, to the second, while `on`: for a clock that counts in a line. The
// store's own `now` moves by the minute, which is what the rows need.
export function useSecond(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [on])
  // Off, the time is read when asked: nothing redraws for it.
  // eslint-disable-next-line react-hooks/purity -- read on each draw on purpose
  return on ? now : Date.now()
}

export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const m = window.matchMedia(query)
    const fn = () => setOn(m.matches)
    fn()
    m.addEventListener('change', fn)
    return () => m.removeEventListener('change', fn)
  }, [query])
  return on
}
