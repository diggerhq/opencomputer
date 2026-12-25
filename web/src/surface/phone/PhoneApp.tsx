import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useList, useS, useSurface } from '../hooks'
import { I } from '../ui/icons'
import { ThreadPane } from '../ui/ThreadPane'
import { PhoneContext } from './context'
import { useHeld } from './held'
import { PhoneHome } from './PhoneHome'
import { PhoneThreads } from './PhoneThreads'
import { Question } from './Question'

// The surface at phone width (work 195): one screen at a time, and the list's own rows (Home,
// Threads, the person) at the foot, where a thumb is. The same store, home, list and thread page as
// the wide layout; only the frame differs.

export function PhoneApp({ me }: { me?: ReactNode }) {
  const loc = useS((s) => s.loc)
  const ready = useS((s) => s.ready)
  return (
    <PhoneContext.Provider value={true}>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1">
          {ready &&
            (loc.question ? (
              <Question key={loc.question} needId={loc.question} />
            ) : loc.thread ? (
              <section className="@container absolute inset-0 flex flex-col overflow-hidden pt-[env(safe-area-inset-top)]" id="thread">
                <ThreadPane key={loc.thread} sid={loc.thread} />
              </section>
            ) : loc.threads ? (
              <PhoneThreads />
            ) : (
              <PhoneHome start={loc.start} />
            ))}
        </div>
        {!loc.thread && !loc.question && <Foot threads={loc.threads} me={me} />}
      </div>
    </PhoneContext.Provider>
  )
}

function Foot({ threads, me }: { threads: boolean; me?: ReactNode }) {
  const surface = useSurface()
  // Less what waits to go: answered is answered.
  const needsYou = useList().needsYou - useHeld((s) => s.held.length)
  const name = surface.host.name ?? ''
  const row = (on: boolean) => cn('text-muted-foreground min-h-11 flex-1 gap-2 font-normal', on && 'bg-row-selected text-strong')
  return (
    <nav className="bg-sidebar flex flex-none items-center gap-1 border-t px-2 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] select-none">
      <Button variant="ghost" className={row(!threads)} aria-current={threads ? undefined : 'page'} onClick={() => (threads ? surface.openHome() : toTop())}>
        {I.home}Home
        {needsYou > 0 && (
          <span className="bg-status-pending-bg text-status-pending rounded-full px-1.5 text-xs leading-[1.125rem] font-semibold tabular-nums" aria-label={`${needsYou} need you`}>
            {needsYou}
          </span>
        )}
      </Button>
      <Button variant="ghost" className={row(threads)} aria-current={threads ? 'page' : undefined} onClick={() => (threads ? toTop() : surface.openThreads())}>
        <span className="[&_svg]:size-4">{I.threads}</span>Threads
      </Button>
      {me ? (
        // The account's circle at the size of the list's.
        <span className="flex-none [&_button>span]:size-7">{me}</span>
      ) : (
        name && (
          <span className="flex size-11 flex-none items-center justify-center">
            <span className="bg-pressed flex size-7 items-center justify-center rounded-full text-xs font-medium">{name[0].toUpperCase()}</span>
          </span>
        )
      )}
    </nav>
  )
}

// Tapping the row one is on goes to its top, as phones do.
const toTop = () => document.querySelector('[data-phone-scroll], [data-slot="surface-list"]')?.scrollTo({ top: 0, behavior: 'smooth' })
