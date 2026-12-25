import type { ReactNode, RefObject } from 'react'
import { House, ListTree } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import { useList, useS, useSurface } from '../hooks'
import { Composer } from '../ui/Composer'
import { ThreadPane } from '../ui/ThreadPane'
import { PhoneContext } from './context'
import { useHeld } from './held'
import { Foot } from './kit'
import { PhoneHome } from './PhoneHome'
import { PhoneThreads } from './PhoneThreads'
import { useViewport } from './viewport'

// The surface at phone width (work 195): one screen at a time over a foot that stays, the box and,
// outside a thread, the list's own rows (Home, Threads, the person). The same store, home, list and
// thread page as the wide layout; only the frame differs.

// The part of the window a keyboard leaves, in `root`, the surface's own element.
export function PhoneFrame({ root, children }: { root: RefObject<HTMLElement | null>; children: ReactNode }) {
  useViewport(root)
  return <div className="flex h-full flex-col">{children}</div>
}

export function PhoneApp({ me }: { me?: ReactNode }) {
  const loc = useS((s) => s.loc)
  const ready = useS((s) => s.ready)
  return (
    <PhoneContext.Provider value={true}>
      {loc.thread ? (
        <section className="@container flex min-h-0 flex-1 flex-col overflow-hidden pt-[env(safe-area-inset-top)]" id="thread">
          {ready && <ThreadPane key={loc.thread} sid={loc.thread} />}
        </section>
      ) : (
        <>
          <div className="relative min-h-0 flex-1">{ready && (loc.threads ? <PhoneThreads /> : <PhoneHome />)}</div>
          <Foot>
            <NewBox focus={loc.start} />
            <Tabs threads={loc.threads} me={me} />
          </Foot>
        </>
      )}
    </PhoneContext.Provider>
  )
}

// The box starts a thread. A phone's keyboard comes up when asked for: by New thread, or a tap here.
function NewBox({ focus }: { focus: boolean }) {
  const surface = useSurface()
  return (
    <Composer
      draftKey="new"
      placeholder="Start a new thread…"
      // eslint-disable-next-line jsx-a11y/no-autofocus
      autoFocus={focus}
      onSend={(text) => void surface.start(text, { open: true, draftKey: 'new', settings: {} })}
    />
  )
}

function Tabs({ threads, me }: { threads: boolean; me?: ReactNode }) {
  const surface = useSurface()
  // Less what waits to go: answered is answered.
  const needsYou = useList().needsYou - useHeld((s) => s.held.length)
  const tab = (on: boolean) =>
    cn(
      'text-meta focus-visible:focus-ring active:text-foreground flex h-11 flex-1 items-center justify-center gap-2 rounded-md outline-none transition-colors duration-100 [&_svg]:size-[1.125rem]',
      on ? 'text-strong font-medium' : 'text-faint',
    )
  return (
    <nav className="-mb-1 flex items-center pt-1 select-none in-data-[keyboard]:hidden">
      <button type="button" className={tab(!threads)} aria-current={threads ? undefined : 'page'} onClick={() => (threads ? surface.openHome() : toTop())}>
        <House strokeWidth={threads ? 1.75 : 2.25} />
        Home
        {needsYou > 0 && (
          <span className="bg-status-pending-bg text-status-pending rounded-full px-1.5 text-xs leading-[1.125rem] font-semibold tabular-nums" aria-label={`${needsYou} need you`}>
            {needsYou}
          </span>
        )}
      </button>
      <button type="button" className={tab(threads)} aria-current={threads ? 'page' : undefined} onClick={() => (threads ? toTop() : surface.openThreads())}>
        <ListTree strokeWidth={threads ? 2.25 : 1.75} />
        Threads
      </button>
      {/* The account's circle at the size of the list's. */}
      <span className="flex flex-1 justify-center [&_button>span]:size-6.5">{me ?? <Me name={surface.host.name ?? ''} />}</span>
    </nav>
  )
}

// The person, where the host has no account menu of its own (the desktop bundle in a narrow window).
function Me({ name }: { name: string }) {
  const { dark, setDark } = useTheme()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label="You" className="focus-visible:focus-ring flex size-11 items-center justify-center rounded-md outline-none">
          <span className="bg-pressed text-foreground flex items-center justify-center rounded-full text-xs font-medium">{(name[0] ?? '?').toUpperCase()}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="min-w-44">
        <DropdownMenuItem className="min-h-11" onSelect={() => setDark(!dark)}>
          {dark ? 'Light theme' : 'Dark theme'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Tapping the tab one is on goes to its top, as phones do.
const toTop = () => document.querySelector('[data-phone-scroll], [data-slot="surface-list"]')?.scrollTo({ top: 0, behavior: 'smooth' })
