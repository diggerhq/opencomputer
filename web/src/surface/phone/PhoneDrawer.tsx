import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { I } from '../ui/icons'
import { List } from '../ui/List'
import { startThread } from '../ui/start-thread'
import type { Surface } from '../store/surface-store'
import { useKeptScroll } from './context'
import { useNeedsYou } from '../held'
import { atOnce } from './nav'
import { PANE_WIDTH, paneMoves, paneRole, scrimMoves, usePaneFocus } from './pane'

function search(surface: Surface) {
  atOnce(() => surface.openPane('search'))
  document.querySelector<HTMLElement>('[role="dialog"] [role="combobox"]')?.focus()
}

// The sidebar of the wide layout, tucked away (work 195): it slides in from the left over home or a
// thread. A tap beside it, a swipe or back puts it away. What is pressed most, Home, Search and New, is at
// its foot, under the thumb; the account, which hardly ever is, at its head.
export function PhoneDrawer({ open, me }: { open: boolean; me?: ReactNode }) {
  const surface = useSurface()
  const ready = useS((s) => s.ready)
  const offline = useS((s) => s.status === 'offline')
  const home = useS((s) => !s.loc.thread)
  const needsYou = useNeedsYou().length
  const { dark, setDark } = useTheme()
  const list = useKeptScroll('threads', (el) => el.querySelector('[data-slot="surface-list"]'))
  const name = surface.host.name ?? ''
  const uiDate = surface.host.app?.uiDate
  const pane = useRef<HTMLDivElement>(null)
  // Search, opened from it, has the focus while it is there.
  usePaneFocus(pane, useS((s) => s.loc.pane === 'threads'))
  return (
    <div className="contents" inert={!open}>
      <Pressable type="button" aria-label="Close" data-scrim-of="threads" className={cn(scrimMoves(open), 'z-chrome')} onClick={() => surface.closePane()} />
      <div
        ref={pane}
        {...paneRole(open)}
        aria-label="Threads"
        data-pane-of="threads"
        className={cn('bg-sidebar absolute inset-y-0 left-0 z-chrome flex flex-col pt-[env(safe-area-inset-top)] outline-none select-none', PANE_WIDTH, paneMoves('threads', open))}
      >
        <div className="text-muted-foreground text-meta flex h-12 flex-none items-center gap-1 pr-1 pl-3">
          {me ??
            (name && (
              <span className="flex min-w-0 items-center gap-2">
                <span className="bg-pressed text-foreground flex size-6 flex-none items-center justify-center rounded-full text-xs font-medium">{name[0].toUpperCase()}</span>
                <span className="min-w-0">
                  <span className="block truncate">{name}</span>
                  {uiDate && <span className="text-faint block truncate text-xs">UI of {uiDate.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span>}
                </span>
              </span>
            ))}
          {offline && <span className="text-faint ml-1">Offline</span>}
          <span className="flex-1" />
          <Button variant="ghost" size="icon-touch" aria-label="Theme" onClick={() => setDark(!dark)}>
            {I.theme}
          </Button>
          {surface.host.signOut && (
            <Button variant="ghost" size="icon-touch" aria-label="Sign out" onClick={() => surface.host.signOut?.()}>
              {I.signOut}
            </Button>
          )}
        </div>
        <div ref={list} className="relative flex min-h-0 flex-1 flex-col">
          {ready && <List />}
        </div>
        <div className="flex flex-none gap-1.5 px-2 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <Button
            variant="ghost"
            size="row"
            tone="strong"
            className="min-w-0 flex-1 justify-start"
            aria-current={home ? 'page' : undefined}
            onClick={() => surface.openHome()}
          >
            {I.home}Home
            {needsYou > 0 && (
              <span className="bg-status-pending-bg text-status-pending ml-auto rounded-full px-1.5 text-xs leading-[1.125rem] font-semibold tabular-nums" aria-label={`${needsYou} need you`}>
                {needsYou}
              </span>
            )}
          </Button>
          <Button variant="ghost" size="icon-touch" className="flex-none [&_svg]:size-4" aria-label="Search" onClick={() => search(surface)}>
            {I.search}
          </Button>
          {/* The keyboard comes up only for a focus given within the tap. */}
          <Button variant="secondary" size="touch" className="flex-none" aria-label="New thread" onClick={() => startThread(surface, atOnce)}>
            {I.plus}New
          </Button>
        </div>
      </div>
    </div>
  )
}
