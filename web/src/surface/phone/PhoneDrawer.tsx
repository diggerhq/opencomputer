import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { AccountMenu } from '../ui/AccountMenu'
import { I } from '../ui/icons'
import { MenuButton, type MenuItem } from '../ui/MenuButton'
import { PhoneList } from './PhoneList'
import { X } from 'lucide-react'
import { startThread } from '../ui/start-thread'
import type { Surface } from '../store/surface-store'
import { useKeptScroll } from './context'
import { atOnce } from './nav'
import { paneMoves, paneRole, scrimMoves, usePaneFocus } from './pane'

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
  const { dark, setDark } = useTheme()
  const list = useKeptScroll('threads', (el) => el.querySelector('[data-slot="surface-list"]'))
  const name = surface.host.name ?? ''
  const team = useS((s) => s.listMode === 'team')
  const doneOpen = useS((s) => s.doneOpen)
  // What the phone's list leaves out (mock 3), behind the avatar.
  const more = (): MenuItem[] => [
    { label: 'Bots', onSelect: () => surface.openBots() },
    { label: 'Scheduled', onSelect: () => surface.openScheduled() },
    { label: team ? 'My threads' : 'Team threads', onSelect: () => surface.setListMode(team ? 'mine' : 'team') },
    { label: doneOpen ? 'Hide done' : 'Show done', onSelect: () => surface.toggleDone() },
    { label: dark ? 'Light theme' : 'Dark theme', onSelect: () => setDark(!dark) },
    ...(surface.host.signOut ? ['sep' as const, { label: 'Sign out', onSelect: () => surface.host.signOut?.() }] : []),
  ]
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
        className={cn('bg-sidebar absolute inset-y-0 left-0 z-chrome flex flex-col pt-[env(safe-area-inset-top)] outline-none select-none', 'w-full', paneMoves('threads', open))}
      >
        <div className="flex h-12 flex-none items-center px-1">
          <Button variant="ghost" size="icon-touch" aria-label="Close" onClick={() => surface.closePane()}>
            <X className="size-5" />
          </Button>
          {offline && <span className="text-faint text-meta ml-1">Offline</span>}
          <span className="flex-1" />
          <Button variant="ghost" size="icon-touch" className="[&_svg]:size-[1.125rem]" aria-label="Search" onClick={() => search(surface)}>
            {I.search}
          </Button>
        </div>
        <div ref={list} className="relative flex min-h-0 flex-1 flex-col">
          {ready && <PhoneList />}
        </div>
        <div className="flex flex-none items-center gap-1.5 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {me ? (
            // The web's own account menu (web.tsx): what the list leaves out is beside it.
            <>
              {me}
              <MenuButton label="More" items={more} className="size-11" />
            </>
          ) : (surface.host.account ? (
              <AccountMenu name={name} side="top" extra={more()} />
            ) : (
              <MenuButton label="Account" items={more} className="size-11 rounded-full" icon={<Avatar name={name} />} />
            ))}
          <span className="flex-1" />
          {/* The keyboard comes up only for a focus given within the tap. */}
          <Button variant="secondary" size="touch" shape="pill" className="flex-none" aria-label="New thread" onClick={() => startThread(surface, atOnce)}>
            {I.plus}New
          </Button>
        </div>
      </div>
    </div>
  )
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="bg-pressed text-foreground flex size-8 items-center justify-center rounded-full text-sm font-medium">{(name[0] ?? '·').toUpperCase()}</span>
  )
}
