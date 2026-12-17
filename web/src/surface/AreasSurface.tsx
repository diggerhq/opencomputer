import { useEffect, useState } from 'react'
import { TooltipProvider } from '@/components/ui/tooltip'
import '@/index.css'
import { AreasContext, useA, useAreas, useMedia, useOpenArea } from './areas-hooks'
import { createAreas, type Areas } from './store/areas-store'
import type { AreasSource } from './store/areas-source'
import { urlLocationPort } from './store/location'
import { AreaSettings } from './ui/AreaSettings'
import { AreasPalette } from './ui/AreasPalette'
import { AreasKeysSheet, AreasToasts, LiveRegions } from './ui/AreasChrome'
import { bindAreasKeys } from './ui/areas-keys'
import { Focus } from './ui/Focus'
import { Needs } from './ui/Needs'
import { Sessions } from './ui/Sessions'
import { Sidebar } from './ui/Sidebar'
import { Stand } from './ui/Stand'

// The view of areas and work (design 025 section 5): the sidebar, and one
// screen beside it. `source` is where its rows come from and its acts go; the
// demo host passes recorded rows (areas-demo.ts).

// Under 700 px there is one column and the screens stack (8.12.8).
const WIDE = '(min-width: 700px)'

function Shell() {
  const areas = useAreas()
  const loc = useA((s) => s.loc)
  const railKept = useA((s) => s.rail)
  const needs = useA((s) => s.needs.count)
  const open = useOpenArea()
  const wide = useMedia(WIDE)
  const roomy = useMedia('(min-width: 960px)')

  useEffect(() => bindAreasKeys(areas), [areas])
  // The tab says when something needs the person.
  useEffect(() => {
    document.title = `${needs ? `(${needs}) ` : ''}OpenComputer`
  }, [needs])

  // `home` is the sidebar's list on a phone, and the open area beside it otherwise.
  const screen =
    loc.screen === 'needs' ? (
      <Needs loc={loc} />
    ) : loc.screen === 'focus' ? (
      <Focus loc={loc} />
    ) : loc.screen === 'sessions' ? (
      <Sessions loc={loc} />
    ) : loc.screen === 'settings' ? (
      <AreaSettings loc={loc} />
    ) : loc.screen === 'area' ? (
      <Stand key={loc.area} area={loc.area} back={!wide} />
    ) : wide ? (
      <Stand key={open ?? ''} area={open ?? ''} />
    ) : null

  return (
    <TooltipProvider delayDuration={500}>
      <div
        className="surface bg-background text-foreground fixed inset-0 h-dvh overflow-x-hidden overflow-y-hidden text-sm antialiased"
        data-slot="areas-surface"
        data-screen={loc.screen}
      >
        <div className="flex h-full">
          {/* The in-depth view runs edge to edge (5.6). */}
          {loc.screen === 'sessions' ? null : wide ? <Sidebar rail={railKept || !roomy || loc.screen === 'focus'} /> : loc.screen === 'home' && <Sidebar rail={false} full />}
          {screen && <main className="relative flex min-w-0 flex-1">{screen}</main>}
        </div>
        <AreasKeysSheet />
        <AreasPalette />
        <AreasToasts />
        <LiveRegions />
      </div>
    </TooltipProvider>
  )
}

export function AreasSurface({ source, base }: { source: AreasSource; base: string }) {
  // Made in an effect: a closed store is never reused (StrictMode mounts twice).
  const [areas, setAreas] = useState<Areas | null>(null)
  useEffect(() => {
    const key = `oc-areas:${source.principal.org}:${source.principal.subject}`
    const made = createAreas({
      source,
      location: urlLocationPort(base),
      kept: {
        get: () => localStorage.getItem(key),
        set: (v) => localStorage.setItem(key, v),
      },
      wide: () => window.matchMedia(WIDE).matches,
    })
    // The store is an external system made here and closed in the cleanup;
    // publishing it is the one render this effect causes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAreas(made)
    return () => made.close()
  }, [source, base])
  if (!areas) return null
  return (
    <AreasContext.Provider value={areas}>
      <Shell />
    </AreasContext.Provider>
  )
}
