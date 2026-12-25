import type { ReactNode, RefObject } from 'react'
import { House, ListTree } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import { useHome, useList, useS, useSurface } from '../hooks'
import { Composer } from '../ui/Composer'
import { usePath } from '../ui/home-row'
import { ThreadPane } from '../ui/ThreadPane'
import { TRAY } from '../ui/Tray'
import { PhoneContext } from './context'
import { heldKey, useAnswerNeed, useHeld, useReply } from './held'
import { Foot } from './kit'
import { useShown } from './nav'
import { PhoneHome } from './PhoneHome'
import { Asked, Close } from './PhoneStep'
import { PhoneThreads } from './PhoneThreads'
import { useViewport } from './viewport'

// The surface at phone width (work 195): one screen at a time over a foot that stays, the box and,
// outside a thread, its tabs, under a head that says where this is. The same store, home, list and
// thread page as the wide layout; only the frame differs.

// The part of the window a keyboard leaves, in `root`, the surface's own element.
export function PhoneFrame({ root, children }: { root: RefObject<HTMLElement | null>; children: ReactNode }) {
  useViewport(root)
  return <div className="flex h-full flex-col">{children}</div>
}

export function PhoneApp({ me }: { me?: ReactNode }) {
  const surface = useSurface()
  const loc = useShown()
  const ready = useS((s) => s.ready)
  return (
    <PhoneContext.Provider value={true}>
      {loc.thread ? (
        <section className="@container flex min-h-0 flex-1 flex-col overflow-hidden pt-[env(safe-area-inset-top)]" id="thread">
          {ready && <ThreadPane key={loc.thread} sid={loc.thread} />}
        </section>
      ) : (
        <>
          <header className="flex h-12 flex-none items-center justify-between pr-1.5 pl-4 mt-[env(safe-area-inset-top)] select-none">
            <h1 className="text-strong text-xl font-medium tracking-tight">{loc.threads ? 'Threads' : 'Home'}</h1>
            {/* The account's circle at the size of the list's. */}
            <span className="flex [&_button>span]:size-7">{me ?? <Me name={surface.host.name ?? ''} />}</span>
          </header>
          <div className="relative min-h-0 flex-1">{ready && (loc.threads ? <PhoneThreads /> : <PhoneHome />)}</div>
          <Foot>
            <NewBox focus={loc.start} />
            <Tabs threads={loc.threads} />
          </Foot>
        </>
      )}
    </PhoneContext.Provider>
  )
}

// The box starts a thread; with a question of home taken up, it answers that, which stands over it
// as what a chat's reply is to. A phone's keyboard comes up when asked for: by a tap here, or on Reply.
function NewBox({ focus }: { focus: boolean }) {
  const surface = useSurface()
  const answer = useAnswerNeed()
  const id = useReply((s) => s.need)
  const held = useHeld((s) => s.held)
  // Still open, and not answered a moment ago.
  const row = useHome().needsYou.find((r) => r.kind === 'need' && r.id === id && !held.includes(heldKey('need', r.id)))
  const need = useS((s) => (row ? s.rows.need.get(row.id) : undefined))
  const from = usePath(row?.threadId ?? '', row?.topId ?? '')
  if (!need)
    return (
      <Composer
        draftKey="new"
        placeholder="Start a new thread…"
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={focus}
        // Started from New, the thread takes its place: back is where the person was before.
        onSend={(text) => void surface.start(text, { open: true, draftKey: 'new', settings: {}, replace: focus })}
      />
    )
  const key = `need:${need.id}`
  const leave = () => {
    useReply.setState({ need: null })
    ;(document.activeElement as HTMLElement | null)?.blur()
  }
  return (
    <Composer
      key={key}
      draftKey={key}
      placeholder="Answer…"
      noFiles
      above={
        <section aria-label="Answering" className={cn(TRAY, '-mx-1 -mt-1 mb-1 max-h-[40dvh] overflow-y-auto overscroll-contain p-3.5')}>
          <Asked what={row?.what ?? need.what} more={from} corner={<Close label="Not now" run={leave} />} />
        </section>
      }
      onSend={(text) => {
        // Undone, it is being written again.
        answer(need, { text }, () => {
          surface.setDraft(key, text)
          useReply.setState({ need: need.id })
        })
        surface.setDraft(key, '')
        leave()
      }}
    />
  )
}

function Tabs({ threads }: { threads: boolean }) {
  const surface = useSurface()
  // Less what waits to go: answered is answered.
  const needsYou = useList().needsYou - useHeld((s) => s.held.length)
  const tab = (on: boolean) =>
    cn(
      'focus-visible:focus-ring flex h-12 flex-1 flex-col items-center justify-center gap-1 rounded-md text-[0.6875rem] leading-none outline-none transition-colors duration-100 [&_svg]:size-[1.375rem]',
      on ? 'text-strong font-medium' : 'text-faint active:text-foreground',
    )
  return (
    <nav className="-mb-1.5 flex pt-1 select-none in-data-[keyboard]:hidden">
      <button type="button" className={tab(!threads)} aria-current={threads ? undefined : 'page'} onClick={() => (threads ? surface.openHome() : toTop())}>
        <span className="relative">
          <House strokeWidth={threads ? 1.75 : 2.25} />
          {needsYou > 0 && (
            <span
              className="bg-status-pending text-sidebar ring-sidebar absolute -top-1.5 left-3 min-w-4 rounded-full px-1 text-center text-[0.6875rem] leading-4 font-semibold tabular-nums ring-2"
              aria-label={`${needsYou} need you`}
            >
              {needsYou}
            </span>
          )}
        </span>
        Home
      </button>
      <button type="button" className={tab(threads)} aria-current={threads ? 'page' : undefined} onClick={() => (threads ? toTop() : surface.openThreads())}>
        <ListTree strokeWidth={threads ? 2.25 : 1.75} />
        Threads
      </button>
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
      <DropdownMenuContent side="bottom" align="end" className="min-w-44">
        <DropdownMenuItem className="min-h-11" onSelect={() => setDark(!dark)}>
          {dark ? 'Light theme' : 'Dark theme'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Tapping the tab one is on goes to its top, as phones do.
const toTop = () => document.querySelector('[data-phone-scroll], [data-slot="surface-list"]')?.scrollTo({ top: 0, behavior: 'smooth' })
