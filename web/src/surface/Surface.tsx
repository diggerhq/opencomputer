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
import { Pressable } from '@/components/ui/pressable'
import { Kbd } from '@/components/ui/kbd'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import '@/index.css'
import { atHome, type Host } from './host'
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
import { AccountMenu } from './ui/AccountMenu'
import { AppUpdatePill } from './ui/AppUpdatePill'
import { DesktopApp } from './ui/DesktopApp'
import { Palette } from './ui/Palette'
import { Home } from './ui/Home'
import { Bots } from './ui/Bots'
import { Scheduled } from './ui/Scheduled'
import { HomeAndNew } from './ui/HomeAndNew'
import { ThreadPane } from './ui/ThreadPane'
import { CallHost, CallPill } from './voice/CallPanel'
import { voiceEnabled } from './voice/live'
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
// Whose app this is, at a glance: the mark and the name at the head of the list.
function Brand() {
  return (
    <span className="text-muted-foreground flex min-w-0 flex-1 items-center gap-2 pl-1 font-medium select-none">
      <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-5 flex-none rounded-sm" />
      <span className="truncate">OpenComputer</span>
    </span>
  )
}

function SearchButton({
  short,
  className,
}: {
  short?: boolean
  className?: string
}) {
  const surface = useSurface()
  const button = (
    <Pressable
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
          <Kbd className="text-faint min-w-0 bg-transparent px-0 shadow-none">
            ⌘K
          </Kbd>
        </>
      )}
    </Pressable>
  )
  return short ? (
    <Tip
      label={
        <>
          Search <Kbd>⌘K</Kbd>
        </>
      }
    >
      {button}
    </Tip>
  ) : (
    button
  )
}

function Shell({ me: meSlot, banner }: { me?: ReactNode; banner?: ReactNode }) {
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
  // Which of the person's bots are published is the API's to say, not the feed's: asked again when they have another.
  const bots = useS((s) =>
    [...s.rows.session.values()]
      .filter((t) => t.bot && t.owner.id === s.me)
      .map((t) => t.id)
      .sort()
      .join(' '),
  )
  useEffect(() => {
    if (bots) void surface.readBots()
  }, [bots, surface])
  // The dashboard's theme (`.dark` on <html>), so the two toggles agree.
  const { dark, setDark } = useTheme()

  useEffect(
    () => (root.current ? bindKeys(root.current, surface) : undefined),
    [surface],
  )
  // The tab says when something needs the person (R27); a demo's never does.
  const marked = needsYou && !surface.host.demo
  useEffect(() => {
    document.title = `${marked ? '● ' : ''}OpenComputer`
  }, [marked])

  const home = atHome(loc)
  const me = surface.host.name ?? ''
  const web = surface.host.platform === 'web'

  // A call (design 035) shows at the top of the list on pages without a thread; a thread has it in its header.
  const [voice] = useState(voiceEnabled)
  const callHere = loc.result ? null : loc.thread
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
      <Pressable
        className={cn(
          OVER,
          'flex w-10.5 items-center justify-center [&_svg]:size-4',
        )}
        aria-label={listHidden ? 'Show list' : 'Hide list'}
        onClick={() => surface.toggleList()}
      >
        {I.side}
      </Pressable>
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
            <div className="flex min-h-0 flex-1">
              <aside
                className={cn(
                  'bg-sidebar relative flex w-68 flex-none flex-col border-r select-none',
                  listHidden && '-ml-68',
                )}
              >
                <div
                  className={cn('flex h-12 flex-none items-center px-2', DRAG)}
                >
                  {/* These two stay where they are when the list goes. */}
                  <div
                    className={cn(
                      'flex items-center',
                      listHidden ? 'fixed top-2 left-2 z-10' : 'min-w-0 flex-1',
                    )}
                  >
                    {sideButton}
                    {!listHidden && <Brand />}
                    <SearchButton short />
                  </div>
                </div>
                <HomeAndNew />
                {ready && voice && !listHidden && !(loc.thread && !loc.result) && (
                  <CallPill here={callHere} className="mx-2 mb-2" />
                )}
                {ready ? <List /> : <div className="flex-1" />}
                {/* A voice call (design 035) runs here, so it outlives the page it began on. */}
                {ready && <CallHost />}
                {!listHidden && (
                  <AppUpdatePill className="mx-3 mb-2 self-start" />
                )}
                <div className="text-muted-foreground text-meta flex items-center gap-1 border-t px-2 py-2">
                  {meSlot ??
                    (surface.host.account ? (
                      <AccountMenu name={me} />
                    ) : (
                      <>
                        {me && (
                          <span className="bg-pressed text-foreground mr-1.5 flex size-6 items-center justify-center rounded-full text-xs font-medium">
                            {me[0].toUpperCase()}
                          </span>
                        )}
                        <span className="truncate">{me}</span>
                      </>
                    ))}
                  {status === 'offline' && (
                    <span className="text-faint ml-2">Offline</span>
                  )}
                  <span className="flex-1" />
                  {web && <DesktopApp />}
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
                className="relative flex min-w-0 flex-1"
                data-mode={home ? 'home' : loc.thread ? 'thread' : loc.bots ? 'bots' : 'scheduled'}
              >
                <section
                  className="@container flex min-w-0 flex-1 flex-col overflow-hidden"
                  id="thread"
                >
                  {ready && loc.thread && (
                    <ThreadPane
                      key={loc.thread}
                      sid={loc.thread}
                      settings={loc.settings}
                    />
                  )}
                  {ready && home && <Home />}
                  {ready && !loc.thread && loc.scheduled && <Scheduled />}
                  {ready && !loc.thread && loc.bots && <Bots />}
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
