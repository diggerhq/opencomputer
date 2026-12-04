import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import '@/index.css'
import type { Host } from './host'
import {
  SurfaceContext,
  useList,
  useOpenTrackId,
  useS,
  useSurface,
} from './hooks'
import {
  createSurface,
  type Surface as SurfaceApi,
} from './store/surface-store'
import { idbStorage } from './store/idb'
import { sideOf } from './store/surface-state'
import { WorkSkeleton } from '@/components/work-skeleton'
import { I } from './ui/icons'
import { DRAG } from './ui/pane-classes'
import { Tip } from './ui/Tip'
import { KeysSheet, Toasts } from './ui/Chrome'
import { bindKeys } from './ui/keys'
import { List } from './ui/List'
import { Palette } from './ui/Palette'
import { StartBox } from './ui/StartBox'
import { ThreadPane } from './ui/ThreadPane'
import { FocusSide, TrackPane } from './ui/TrackPane'

// The surface (spec part one): the list, the two panes, and what opens over
// them. The same tree in the web tab and the Mac app; `host` is the difference.

const Review = lazy(() => import('./ui/Review'))

// The track page (`k`): its conversation, with the side pane in it. Focus:
// one thread full width, its track's side pane beside it on demand (work 155).
type Mode = 'k' | 'focus' | 'new'

// How the two sections share the width in each mode.
const PANE =
  'flex min-w-0 flex-col overflow-hidden transition-[flex-grow,flex-basis,opacity] duration-200 ease-out'
const TRACK: Record<Mode, string> = {
  k: 'basis-0 grow',
  focus: 'basis-0 grow-0 opacity-0',
  new: 'basis-0 grow-0 opacity-0',
}
const THREAD: Record<Mode, string> = {
  k: 'basis-0 grow-0 opacity-0',
  focus: 'basis-0 grow',
  new: 'basis-0 grow-0 opacity-0',
}

function Shell({
  account,
  me: meSlot,
  banner,
}: {
  account?: ReactNode
  me?: ReactNode
  banner?: ReactNode
}) {
  const surface = useSurface()
  const root = useRef<HTMLDivElement>(null)
  const loc = useS((s) => s.loc)
  const ready = useS((s) => s.ready)
  const listHidden = useS((s) => s.listHidden)
  const status = useS((s) => s.status)
  const trackId = useOpenTrackId()
  const side = useS(sideOf)
  const blocked = useList().blocked
  // The dashboard's theme (`.dark` on <html>), so the two toggles agree.
  const { dark, setDark } = useTheme()

  useEffect(
    () => (root.current ? bindKeys(root.current, surface) : undefined),
    [surface],
  )
  // On a phone the list and the composer stack, so the composer is never
  // covered. A thread or track steps the list aside; a deep link that is
  // already open does that on the first paint too. The start box keeps the
  // list, the same shape as the loading skeleton.
  const where = `${loc.thread}|${loc.track}|${loc.result}|${loc.start}`
  const lastWhere = useRef(where)
  const phoneSeen = useRef(false)
  useEffect(() => {
    const phone = window.matchMedia('(max-width: 700px)').matches
    if (!phone) return
    const open = Boolean(loc.thread || loc.track)
    if (!phoneSeen.current) {
      phoneSeen.current = true
      if (open && !listHidden) surface.toggleList()
      return
    }
    if (lastWhere.current === where) return
    lastWhere.current = where
    if (open && !listHidden) surface.toggleList()
  }, [where, listHidden, surface, loc.thread, loc.track])
  // The tab says when something is blocked on the person (R27).
  useEffect(() => {
    document.title = `${blocked ? '● ' : ''}OpenComputer`
  }, [blocked])

  const mode: Mode = loc.thread ? 'focus' : loc.track ? 'k' : 'new'
  // The track's side pane beside the thread in focus.
  const focusTrack = mode === 'focus' && side ? side : null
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
        <div className="flex h-full flex-col">
          {banner}
          <div className="hidden h-14 shrink-0 items-center border-b px-2 max-[700px]:flex">
            {meSlot}
          </div>
          <div className="flex min-h-0 flex-1 max-[700px]:flex-col">
            <aside
              className={cn(
                'bg-sidebar relative flex w-68 flex-none flex-col border-r transition-[margin] duration-200 ease-out select-none max-[700px]:max-h-[42%] max-[700px]:min-h-0 max-[700px]:w-full max-[700px]:flex-1 max-[700px]:border-r-0 max-[700px]:border-b',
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
                className={cn(
                  'text-muted-foreground hover:bg-row-hover mx-2 mb-0.5 min-h-11 justify-start gap-2 px-2 font-normal',
                  mode === 'new' && 'bg-row-selected text-strong',
                )}
                onClick={() => surface.openStart()}
              >
                {I.compose}New<Kbd className="ml-auto">N</Kbd>
              </Button>
              <Button
                variant="ghost"
                className="text-muted-foreground hover:bg-row-hover mx-2 mb-1 min-h-11 justify-start gap-2 px-2 font-normal"
                onClick={() => surface.startTrack()}
              >
                {I.track}Start a track<Kbd className="ml-auto">⇧N</Kbd>
              </Button>
              {ready ? <List /> : <div className="flex-1" />}
              <div className="text-muted-foreground text-meta flex items-center gap-1 border-t px-2 py-2 max-[700px]:hidden">
                {meSlot ?? (
                  <>
                    {me && (
                      <span className="bg-secondary text-foreground mr-1.5 flex size-6 items-center justify-center rounded-full text-xs font-medium">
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
              </div>
            </aside>
            <main
              className="relative flex min-w-0 flex-1 max-[700px]:overflow-clip"
              data-mode={mode}
            >
              <section
                className={cn(PANE, 'bg-sidebar/50', TRACK[mode])}
                id="track"
              >
                {ready && trackId && <TrackPane key={trackId} tid={trackId} />}
              </section>
              <section
                className={cn(PANE, '@container', THREAD[mode])}
                id="thread"
              >
                {ready && loc.thread && (
                  <ThreadPane key={loc.thread} sid={loc.thread} />
                )}
              </section>
              {ready && focusTrack && loc.thread && (
                <FocusSide tid={focusTrack} sid={loc.thread} />
              )}
              {loc.result && (
                <Suspense fallback={null}>
                  <Review key={loc.result} resultId={loc.result} />
                </Suspense>
              )}
              {mode === 'new' && <StartBox />}
            </main>
          </div>
        </div>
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
  banner,
}: {
  host: Host
  account?: ReactNode
  me?: ReactNode
  banner?: ReactNode
}) {
  // Made in an effect: a closed surface is never reused (StrictMode mounts twice).
  const [surface, setSurface] = useState<SurfaceApi | null>(null)
  useEffect(() => {
    const key = `oc-surface:${host.principal.org}:${host.principal.subject}`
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
  if (!surface) return <WorkSkeleton />
  return (
    <SurfaceContext.Provider value={surface}>
      <Shell account={account} me={me} banner={banner} />
    </SurfaceContext.Provider>
  )
}
