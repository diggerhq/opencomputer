import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { PaintMark } from '@/components/page-marks'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import '@/index.css'
import type { Host } from './host'
import { SurfaceContext, useList, useS, useSurface } from './hooks'
import {
  createSurface,
  type Surface as SurfaceApi,
} from './store/surface-store'
import { idbStorage } from './store/idb'
import { WorkSkeleton } from '@/components/work-skeleton'
import { I } from './ui/icons'
import { DRAG } from './ui/pane-classes'
import { Tip } from './ui/Tip'
import { KeysSheet, Toasts } from './ui/Chrome'
import { bindKeys } from './ui/keys'
import { List } from './ui/List'
import { AppUpdatePill } from './ui/AppUpdatePill'
import { DesktopApp } from './ui/DesktopApp'
import { Palette } from './ui/Palette'
import { Home } from './ui/Home'
import { HomeAndNew } from './ui/HomeAndNew'
import { ThreadPane } from './ui/ThreadPane'
import { PhoneApp, PhoneFrame } from './phone/PhoneApp'
import { usePhone } from './phone/use-phone'

// The surface (spec part one, design 026 4): the list, then home or a thread's
// page, and what opens over them. The same tree in the web tab and the Mac
// app; `host` is the difference.

const Review = lazy(() => import('./ui/Review'))

// The list's button and search, the two over Home and New, keep to that block's lines: its edges, its corners,
// Home's icon under the first's, and New's last letter under the end of the second (12px and the border).
const OVER =
  'text-muted-foreground hover:bg-row-hover hover:text-foreground h-8 rounded-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-0 focus-visible:ring-inset'

// The way into search that is seen (work 193): it opens the box ⌘K opens. Beside the list's button it says
// its name while there is room, and stays where it is when the list goes.
function SearchButton({ short, className }: { short?: boolean; className?: string }) {
  const surface = useSurface()
  const button = (
    <button
      type="button"
      className={cn(
        OVER,
        'flex items-center gap-2 pl-2 text-left transition-colors outline-none [&_svg]:size-4',
        short ? 'pr-2' : 'pr-3.25',
        className,
      )}
      aria-label="Search"
      onClick={() => surface.setPalette(true)}
    >
      {I.search}
      {!short && (
        <>
          <span className="flex-1">Search</span>
          <Kbd className="text-faint min-w-0 bg-transparent px-0 shadow-none max-[700px]:hidden">⌘K</Kbd>
        </>
      )}
    </button>
  )
  return short ? <Tip label={<>Search <Kbd>⌘K</Kbd></>}>{button}</Tip> : button
}

function Shell({
  me: meSlot,
  banner,
}: {
  me?: ReactNode
  banner?: ReactNode
}) {
  const phone = usePhone()
  const surface = useSurface()
  const root = useRef<HTMLDivElement>(null)
  const loc = useS((s) => s.loc)
  const ready = useS((s) => s.ready)
  const listHidden = useS((s) => s.listHidden)
  const status = useS((s) => s.status)
  const needsYou = useList().needsYou
  useEffect(() => {
    if (ready) surface.host.ready?.()
  }, [ready, surface])
  // The dashboard's theme (`.dark` on <html>), so the two toggles agree.
  const { dark, setDark } = useTheme()

  useEffect(
    () => (root.current ? bindKeys(root.current, surface) : undefined),
    [surface],
  )
  // On a phone the list and the composer stack, so the composer is never
  // covered. A thread steps the list aside; a deep link that is
  // already open does that on the first paint too. The start box keeps the
  // list, the same shape as the loading skeleton.
  const where = `${loc.thread}|${loc.result}|${loc.start}`
  const lastWhere = useRef(where)
  const phoneSeen = useRef(false)
  useEffect(() => {
    const phone = window.matchMedia('(max-width: 700px)').matches
    if (!phone) return
    const open = Boolean(loc.thread)
    if (!phoneSeen.current) {
      phoneSeen.current = true
      if (open && !listHidden) surface.toggleList()
      return
    }
    if (lastWhere.current === where) return
    lastWhere.current = where
    if (open && !listHidden) surface.toggleList()
  }, [where, listHidden, surface, loc.thread])
  // The tab says when something needs the person (R27).
  useEffect(() => {
    document.title = `${needsYou ? '● ' : ''}OpenComputer`
  }, [needsYou])

  const home = !loc.thread
  const me = surface.host.name ?? ''
  const desktop = surface.host.platform === 'desktop'

  const sideButton = (
    <Tip
      label={
        <>
          {listHidden ? 'Show list' : 'Hide list'}
          <Kbd>[</Kbd>
        </>
      }
      side="right"
    >
      <Button
        variant="ghost"
        size="icon-sm"
        className={cn(OVER, 'w-10.5 border-0')}
        aria-label={listHidden ? 'Show list' : 'Hide list'}
        onClick={() => surface.toggleList()}
      >
        {I.side}
      </Button>
    </Tip>
  )

  return (
    <TooltipProvider delayDuration={500}>
      <div
        className="surface bg-background text-foreground fixed inset-0 h-dvh overflow-x-hidden overflow-y-hidden text-sm antialiased"
        data-platform={surface.host.platform}
        data-list={listHidden ? 'hidden' : 'shown'}
        ref={root}
      >
        {phone ? (
          <PhoneFrame root={root}>
            {banner}
            <PhoneApp me={meSlot} />
          </PhoneFrame>
        ) : (
        <div className="flex h-full flex-col">
          {banner}
          <div className="hidden h-14 shrink-0 items-center border-b px-2 max-[700px]:flex">
            {meSlot}
            <SearchButton className="ml-auto h-11 pl-3" />
          </div>
          <div className="flex min-h-0 flex-1 max-[700px]:flex-col">
            <aside
              className={cn(
                'bg-sidebar relative flex w-68 flex-none flex-col border-r select-none max-[700px]:max-h-[42%] max-[700px]:min-h-0 max-[700px]:w-full max-[700px]:flex-1 max-[700px]:border-r-0 max-[700px]:border-b',
                listHidden && '-ml-68 max-[700px]:ml-0 max-[700px]:hidden',
              )}
            >
              <div
                className={cn(
                  'flex h-12 flex-none items-center px-2 max-[700px]:hidden',
                  DRAG,
                )}
              >
                {/* These two stay where they are when the list goes. */}
                <div
                  className={cn(
                    'flex items-center',
                    listHidden ? 'fixed top-2 left-2 z-10' : 'min-w-0 flex-1',
                  )}
                >
                  {sideButton}
                  <SearchButton
                    short={listHidden}
                    className={cn(!listHidden && 'min-w-0 flex-1')}
                  />
                </div>
              </div>
              <HomeAndNew />
              {ready ? <List /> : <div className="flex-1" />}
              {!listHidden && (
                <AppUpdatePill className="mx-3 mb-2 self-start" />
              )}
              <div className="text-muted-foreground text-meta flex items-center gap-1 border-t px-2 py-2 max-[700px]:hidden">
                {meSlot ?? (
                  <>
                    {me && (
                      <span className="bg-pressed text-foreground mr-1.5 flex size-6 items-center justify-center rounded-full text-xs font-medium">
                        {me[0].toUpperCase()}
                      </span>
                    )}
                    <span className="truncate">{me}</span>
                  </>
                )}
                {status === 'offline' && (
                  <span className="text-faint ml-2">Offline</span>
                )}
                <span className="flex-1" />
                {!desktop && <DesktopApp />}
                {surface.host.inspect && (
                  <Tip
                    label={
                      <>
                        Inspect <Kbd>⌘I</Kbd>
                      </>
                    }
                  >
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground"
                      aria-label="Inspect"
                      onClick={() => surface.host.inspect?.(loc.thread)}
                    >
                      {I.inspect}
                    </Button>
                  </Tip>
                )}
                <Tip label="Light or dark">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground"
                    aria-label="Theme"
                    onClick={() => setDark(!dark)}
                  >
                    {I.theme}
                  </Button>
                </Tip>
                <Tip
                  label={
                    <>
                      Shortcuts <Kbd>?</Kbd>
                    </>
                  }
                >
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground"
                    aria-label="Shortcuts"
                    onClick={() => surface.setKeysSheet(true)}
                  >
                    {I.help}
                  </Button>
                </Tip>
                {surface.host.signOut && (
                  <Tip label="Sign out">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground"
                      aria-label="Sign out"
                      onClick={() => surface.host.signOut?.()}
                    >
                      {I.signOut}
                    </Button>
                  </Tip>
                )}
              </div>
            </aside>
            <main
              className="relative flex min-w-0 flex-1 max-[700px]:min-h-0 max-[700px]:overflow-clip"
              data-mode={home ? 'home' : 'thread'}
            >
              <section
                className="@container flex min-w-0 flex-1 flex-col overflow-hidden"
                id="thread"
              >
                {ready && loc.thread && (
                  <ThreadPane key={loc.thread} sid={loc.thread} />
                )}
                {ready && home && <Home />}
              </section>
              {loc.result && (
                <Suspense fallback={null}>
                  <Review key={loc.result} resultId={loc.result} />
                </Suspense>
              )}
            </main>
          </div>
          {listHidden && <AppUpdatePill className="mb-2 self-center" />}
        </div>
        )}
        <Palette />
        <KeysSheet />
        <Toasts />
      </div>
    </TooltipProvider>
  )
}

// `me`: who the person is and the way out to the rest of the host; `banner`,
// what the host must say over everything (billing).
export function Surface({
  host,
  me,
  banner,
}: {
  host: Host
  me?: ReactNode
  // `me` as the phone's layout shows it, at its foot.
  banner?: ReactNode
}) {
  // Made in an effect: a closed surface is never reused (StrictMode mounts twice).
  const [surface, setSurface] = useState<SurfaceApi | null>(null)
  useEffect(() => {
    // Its own, as its database is (store/idb.ts): what the other tree keeps has another shape.
    const key = `oc-things:${host.principal.org}:${host.principal.subject}`
    const made = createSurface({
      host,
      storage: idbStorage(host.principal),
      kept: {
        get: () => localStorage.getItem(key),
        set: (v) => localStorage.setItem(key, v),
      },
    })
    // The surface is an external system made here and closed in the cleanup;
    // publishing it is the one render this effect causes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSurface(made)
    return () => made.close()
  }, [host])
  if (!surface) return <WorkSkeleton wait="surface" />
  return (
    <SurfaceContext.Provider value={surface}>
      <Shell me={me} banner={banner} />
      <PaintMark of="shell" />
    </SurfaceContext.Provider>
  )
}
