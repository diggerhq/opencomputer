import type { ReactNode } from 'react'
import { Home, MessagesSquare, SquarePen } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useList, useS, useSurface } from '../hooks'
import { ThreadPane } from '../ui/ThreadPane'
import { useHeld } from './held'
import { PhoneContext } from './kit'
import { PhoneHome } from './PhoneHome'
import { PhoneStart } from './PhoneStart'
import { PhoneThreads } from './PhoneThreads'
import { Question } from './Question'

// The surface at phone width (work 195): one screen at a time, tabs at the foot, the way a chat app
// is laid out. The same store and the same thread page as the wide layout; only the frame differs.

export function PhoneApp({ me }: { me?: ReactNode }) {
  const loc = useS((s) => s.loc)
  const ready = useS((s) => s.ready)
  const tab = !loc.thread && !loc.start && !loc.question
  return (
    <PhoneContext.Provider value={true}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1">
          {ready &&
            (loc.question ? (
              <Question key={loc.question} needId={loc.question} />
            ) : loc.thread ? (
              <section className="@container absolute inset-0 flex flex-col overflow-hidden pt-[env(safe-area-inset-top)]" id="thread">
                <ThreadPane key={loc.thread} sid={loc.thread} />
              </section>
            ) : loc.start ? (
              <PhoneStart />
            ) : loc.threads ? (
              <PhoneThreads me={me} />
            ) : (
              <PhoneHome me={me} />
            ))}
          {tab && <StartButton />}
        </div>
        <Undo above={tab} />
        {tab && <Tabs threads={loc.threads} />}
      </div>
    </PhoneContext.Provider>
  )
}

function StartButton() {
  const surface = useSurface()
  return (
    <button
      type="button"
      aria-label="New thread"
      onClick={() => surface.openStart()}
      className="bg-primary text-primary-foreground absolute right-4 bottom-4 flex size-14 items-center justify-center rounded-2xl shadow-[0_6px_20px_rgb(0_0_0/0.18)] transition-transform duration-100 active:scale-95 motion-reduce:active:scale-100"
    >
      <SquarePen className="size-5" />
    </button>
  )
}

function Tabs({ threads }: { threads: boolean }) {
  const surface = useSurface()
  // Less what waits to go: answered is answered.
  const needsYou = useList().needsYou - useHeld((s) => s.held.length)
  const tab = (on: boolean, label: string, icon: ReactNode, go: () => void, badge?: number) => (
    <button
      type="button"
      aria-current={on ? 'page' : undefined}
      onClick={() => (on ? scrollTop() : go())}
      className={cn('relative flex h-14 flex-1 flex-col items-center justify-center gap-1 text-[0.6875rem] font-medium outline-none', on ? 'text-strong' : 'text-muted-foreground')}
    >
      <span className="relative [&_svg]:size-[1.375rem]">
        {icon}
        {badge ? (
          <span className="bg-status-pending text-background absolute -top-1 -right-2.5 min-w-4 rounded-full px-1 text-[0.625rem] leading-4 font-semibold tabular-nums">
            {badge}
          </span>
        ) : null}
      </span>
      {label}
    </button>
  )
  return (
    <nav className="bg-background flex flex-none border-t border-border/60 pb-[env(safe-area-inset-bottom)]">
      {tab(!threads, 'Home', <Home strokeWidth={!threads ? 2.25 : 1.75} />, () => surface.openHome(), needsYou)}
      {tab(threads, 'Threads', <MessagesSquare strokeWidth={threads ? 2.25 : 1.75} />, () => surface.openThreads())}
    </nav>
  )
}

// Tapping the tab one is on goes to its top, as phones do.
const scrollTop = () => document.querySelector('[data-phone-scroll]')?.scrollTo({ top: 0, behavior: 'smooth' })

// The last answer that waits to go, with its Undo, over the tabs.
function Undo({ above }: { above: boolean }) {
  const held = useHeld((s) => s.held)
  const undo = useHeld((s) => s.undo)
  const last = held[held.length - 1]
  if (!last) return null
  return (
    <div
      className={cn('pointer-events-none absolute left-3 z-20 flex', above ? 'right-[5.5rem] bottom-[calc(3.5rem+env(safe-area-inset-bottom)+1.25rem)]' : 'right-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] justify-center')}
      role="status"
    >
      <div
        key={last.key}
        className="bg-strong text-background animate-in fade-in-0 slide-in-from-bottom-2 motion-reduce:animate-none pointer-events-auto flex h-12 max-w-full items-center gap-3 rounded-xl pr-1.5 pl-4 shadow-lg duration-200"
      >
        <span className="min-w-0 truncate text-sm">
          Answered <span className="font-semibold">{last.label}</span>
          {held.length > 1 && <span className="opacity-60"> and {held.length - 1} more</span>}
        </span>
        <button type="button" onClick={() => undo(last.key)} className="h-9 flex-none rounded-lg px-3 text-sm font-semibold active:bg-white/15">
          Undo
        </button>
      </div>
    </div>
  )
}
