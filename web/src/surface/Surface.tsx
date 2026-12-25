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
import { ThreadPane } from './ui/ThreadPane'
import { PhoneApp } from './phone/PhoneApp'
import { usePhone } from './phone/use-phone'

// The surface (spec part one, design 026 4): the list, then home or a thread's
// page, and what opens over them. The same tree in the web tab and the Mac
// app; `host` is the difference.

const Review = lazy(() => import('./ui/Review'))

// A row at the top of the list: Home, New thread.
const TOP =
  'text-muted-foreground hover:bg-row-hover mx-2 min-h-9 justify-start gap-2.5 px-2.5 font-normal max-[700px]:min-h-11'

function Shell({
  account,
  me: meSlot,
  phoneMe,
  banner,
}: {
  account?: ReactNode
  me?: ReactNode
  phoneMe?: ReactNode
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
        className={cn(
          'text-muted-foreground max-[700px]:hidden',
          listHidden && 'fixed top-2.5 left-2 z-10',
        )}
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
          <div className="flex h-full flex-col">
            {banner}
            <PhoneApp me={phoneMe} />
          </div>
        ) : (
        <div className="flex h-full flex-col">
          {banner}
          <div className="hidden h-14 shrink-0 items-center border-b px-2 max-[700px]:flex">
            {meSlot}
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
                  'flex h-12 flex-none items-center gap-2 px-3',
                  DRAG,
                )}
              >
                {/* The window's own buttons sit at the left in the Mac app. */}
                {desktop && <span className="flex-1" />}
                {account && (
                  <div className="flex min-w-0 flex-1 items-center">
                    {account}
                  </div>
                )}
                {sideButton}
              </div>
              <Button
                variant="ghost"
                className={cn(TOP, home && 'bg-row-selected text-strong')}
                data-nav="home"
                onClick={() => surface.openHome()}
              >
                {I.home}Home
                {needsYou > 0 && (
                  <span
                    className="bg-status-pending-bg text-status-pending ml-auto rounded-full px-1.5 text-xs leading-[1.125rem] font-semibold tabular-nums"
                    aria-label={`${needsYou} need you`}
                  >
                    {needsYou}
                  </span>
                )}
              </Button>
              <Button
                variant="ghost"
                className={cn(TOP, 'mb-1')}
                onClick={() => surface.openStart()}
              >
                {I.compose}New thread<Kbd className="ml-auto">⌘⇧O</Kbd>
              </Button>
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

// `account`: what the host shows of where the person is (the web tab's
// organization and its switcher); `me`, who they are and the way out to the
// rest of the host; `banner`, what the host must say over everything
// (billing).
export function Surface({
  host,
  account,
  me,
  phoneMe,
  banner,
}: {
  host: Host
  account?: ReactNode
  me?: ReactNode
  // `me` as the phone's layout shows it, in the corner of its bar.
  phoneMe?: ReactNode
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
      <Shell account={account} me={me} phoneMe={phoneMe} banner={banner} />
      <PaintMark of="shell" />
    </SurfaceContext.Provider>
  )
}
