import type { ReactNode, RefObject } from 'react'
import { House, ListTree } from 'lucide-react'
import type { NeedRow } from '@opencomputer/sdk/computer'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import { useHome, useS, useSurface } from '../hooks'
import { Composer } from '../ui/Composer'
import { usePath } from '../ui/home-row'
import { ThreadPane } from '../ui/ThreadPane'
import { PhoneContext } from './context'
import { heldKey, useAnswerNeed, useHeld, useReply } from './held'
import { Foot } from './kit'
import { useShown } from './nav'
import { PRESS } from './press'
import { PhoneHome } from './PhoneHome'
import { Asked, Close } from './PhoneStep'
import { PhoneThreads } from './PhoneThreads'
import { useViewport } from './viewport'

// The surface at phone width (work 195): one screen at a time under its title, over a foot that stays:
// the box and, outside a thread, the way between home and the threads. The same store, home, list and
// thread page as the wide layout; only the frame differs.

// The part of the window a keyboard leaves, in `root`, the surface's own element.
export function PhoneFrame({ root, children }: { root: RefObject<HTMLElement | null>; children: ReactNode }) {
  useViewport(root)
  return <div className="relative flex h-full flex-col">{children}</div>
}

export function PhoneApp({ me }: { me?: ReactNode }) {
  const surface = useSurface()
  const loc = useShown()
  const ready = useS((s) => s.ready)
  const { need, from } = useAnswering()
  const needsYou = useNeedsYou()
  return (
    <PhoneContext.Provider value={true}>
      {loc.thread ? (
        <section className="@container flex min-h-0 flex-1 flex-col overflow-hidden pt-[env(safe-area-inset-top)]" id="thread">
          {ready && <ThreadPane key={loc.thread} sid={loc.thread} />}
        </section>
      ) : (
        <>
          <header className="after:from-background relative z-[5] mt-[env(safe-area-inset-top)] flex h-16 flex-none items-center justify-between pt-1 pr-2 pl-5.5 select-none after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-5 after:bg-linear-to-b after:to-transparent">
            <h1 className="text-strong flex items-baseline gap-2 text-[1.75rem] leading-none font-semibold tracking-[-0.022em]">
              {loc.threads ? 'Threads' : needsYou ? 'Needs you' : 'Home'}
              {!loc.threads && needsYou > 0 && <span className="text-faint font-medium tabular-nums">{needsYou}</span>}
            </h1>
            <span className="flex [&_button>span]:size-8">{me ?? <Me name={surface.host.name ?? ''} />}</span>
          </header>
          <div className="relative min-h-0 flex-1">{ready && (loc.threads ? <PhoneThreads /> : <PhoneHome />)}</div>
          {/* Being answered, a question has the screen: the rest steps back, and a tap on it leaves. */}
          {need && <button type="button" aria-label="Not now" className="bg-background/80 animate-in fade-in-0 absolute inset-0 z-[6] duration-200" onClick={leave} />}
          <Foot>
            <div className="flex items-end">
              <Tabs threads={loc.threads} away={!!need} />
              {need ? <AnswerBox need={need} from={from} /> : <NewBox focus={loc.start} />}
            </div>
          </Foot>
        </>
      )}
    </PhoneContext.Provider>
  )
}

// What waits for the person, less what they answered a moment ago: answered is answered.
function useNeedsYou() {
  const held = useHeld((s) => s.held)
  return useHome().needsYou.filter((r) => !held.includes(heldKey(r.kind, r.id))).length
}

// The question of home taken up in the box, while it is still open and not answered a moment ago.
function useAnswering() {
  const id = useReply((s) => s.need)
  const held = useHeld((s) => s.held)
  const row = useHome().needsYou.find((r) => r.kind === 'need' && r.id === id && !held.includes(heldKey('need', r.id)))
  const need = useS((s) => (row ? s.rows.need.get(row.id) : undefined))
  return { need, from: usePath(row?.threadId ?? '', row?.topId ?? '') }
}

const leave = () => {
  useReply.setState({ need: null })
  ;(document.activeElement as HTMLElement | null)?.blur()
}

const BOX = 'min-w-0 flex-1'

function NewBox({ focus }: { focus: boolean }) {
  const surface = useSurface()
  return (
    <Composer
      draftKey="new"
      placeholder="Start a thread…"
      className={BOX}
      // eslint-disable-next-line jsx-a11y/no-autofocus
      autoFocus={focus}
      // Started from New, the thread takes its place: back is where the person was before.
      onSend={(text) => void surface.start(text, { open: true, draftKey: 'new', settings: {}, replace: focus })}
    />
  )
}

// The box with a question over it, which it answers.
function AnswerBox({ need, from }: { need: NeedRow; from: string }) {
  const surface = useSurface()
  const answer = useAnswerNeed()
  const key = `need:${need.id}`
  return (
    <Composer
      key={key}
      draftKey={key}
      placeholder="Answer…"
      noFiles
      className={BOX}
      above={
        <section aria-label="Answering" data-tray="asks" className="max-h-[40dvh] overflow-y-auto overscroll-contain px-3 pt-2.5 pb-3">
          <Asked what={need.what} over={from} corner={<Close label="Not now" run={leave} />} />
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

// Home and Threads, beside the box, which takes their room while something is written.
function Tabs({ threads, away }: { threads: boolean; away: boolean }) {
  const surface = useSurface()
  const needsYou = useNeedsYou()
  const tab = (on: boolean) =>
    cn(PRESS, 'relative flex h-10 w-12 flex-none items-center justify-center rounded-full [&_svg]:size-[1.375rem]', on ? 'bg-fill text-strong' : 'text-muted-foreground active:bg-fill')
  return (
    <nav
      inert={away}
      className={cn(
        'bg-lift shadow-lift mr-2 flex h-12 w-[6.5rem] flex-none items-center overflow-hidden rounded-full p-1 transition-[width,margin,opacity,padding] duration-250 ease-snappy motion-reduce:transition-none',
        'in-data-[keyboard]:mr-0 in-data-[keyboard]:w-0 in-data-[keyboard]:px-0 in-data-[keyboard]:opacity-0',
        away && 'mr-0 w-0 px-0 opacity-0',
      )}
    >
      <button type="button" className={tab(!threads)} aria-label={needsYou ? `Home, ${needsYou} need you` : 'Home'} aria-current={threads ? undefined : 'page'} onClick={() => (threads ? surface.openHome() : toTop())}>
        <House strokeWidth={threads ? 1.75 : 2} />
        {/* On home itself the title says it. */}
        {threads && needsYou > 0 && <span aria-hidden className="bg-status-pending ring-lift absolute top-2 right-2.5 size-2 rounded-full ring-2" />}
      </button>
      <button type="button" className={tab(threads)} aria-label="Threads" aria-current={threads ? 'page' : undefined} onClick={() => (threads ? toTop() : surface.openThreads())}>
        <ListTree strokeWidth={threads ? 2 : 1.75} />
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
        <button type="button" aria-label="You" className={cn(PRESS, 'flex size-12 items-center justify-center rounded-full')}>
          <span className="bg-fill text-foreground flex items-center justify-center rounded-full text-[0.8125rem] font-semibold">{(name[0] ?? '?').toUpperCase()}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="end" className="min-w-48">
        <DropdownMenuItem onSelect={() => setDark(!dark)}>{dark ? 'Light theme' : 'Dark theme'}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Tapping the tab one is on goes to its top, as phones do.
const toTop = () => document.querySelector('[data-phone-scroll], [data-slot="surface-list"]')?.scrollTo({ top: 0, behavior: 'smooth' })
