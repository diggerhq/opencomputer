import { Check, ChevronLeft, ChevronRight, Undo2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import type { ThreadView } from '../store/views'
import { MenuButton, type MenuItem } from '../ui/MenuButton'
import type { SideOf } from '../ui/side-of'
import { goBack } from './nav'
import { PRESS, ROUND } from './press'

// A thread's head on a phone (work 195): back, its name, which opens what is in it, and what is done
// with the thread itself, which the wide layout has under the box. Stop is in the box (Composer).

export function PhoneThreadHead({ thread, working, side, parent, onSide, menu, onDone }: {
  thread: ThreadView
  working: boolean
  side: SideOf | null
  // The thread it is under.
  parent: string | null
  onSide: () => void
  menu: () => MenuItem[]
  onDone: () => void
}) {
  const surface = useSurface()
  const proposed = !thread.done && !working && thread.proposals.some((p) => p.type === 'done')
  const line = thread.done ? (thread.outcome && thread.outcome !== 'done' ? `Done · ${thread.outcome}` : 'Done') : side ? holds(side) : parent
  const name = (
    <>
      <h1 className="text-strong truncate text-[1.0625rem] leading-6 font-semibold tracking-[-0.011em]">{thread.title}</h1>
      {line && (
        <span className="text-muted-foreground flex items-center text-[0.8125rem] leading-4">
          <span className="truncate">{line}</span>
          {side && <ChevronRight className="size-3.5 flex-none" />}
        </span>
      )}
    </>
  )
  const act = cn(PRESS, 'active:bg-fill flex h-9 items-center justify-center rounded-full')
  return (
    <header className="after:from-background relative z-[5] flex h-15 flex-none items-center gap-2.5 px-2 select-none after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-5 after:bg-linear-to-b after:to-transparent">
      <button type="button" aria-label="Back" className={ROUND} onClick={() => goBack(surface)}>
        <ChevronLeft className="-ml-0.5" />
      </button>
      {side ? (
        <button type="button" className={cn(PRESS, 'min-w-0 flex-1 text-left active:scale-100 active:opacity-60')} aria-label={`${thread.title}: what is in it`} onClick={onSide}>
          {name}
        </button>
      ) : (
        <div className="min-w-0 flex-1">{name}</div>
      )}
      <div role="group" aria-label="This thread" className="bg-lift shadow-lift flex h-11 flex-none items-center rounded-full p-1" data-thread-line>
        {thread.done ? (
          <button type="button" className={cn(act, 'text-meta gap-1.5 px-3 font-medium')} onClick={() => surface.reopen(thread.id)}>
            <Undo2 className="size-4" />
            Bring back
          </button>
        ) : (
          // While it works, Done would stop it too: it is in the menu.
          !working && (
            <button
              type="button"
              aria-label="Done"
              className={cn(act, proposed ? 'bg-primary text-primary-foreground text-meta active:bg-primary/85 gap-1.5 pr-3.5 pl-3 font-medium' : 'w-10')}
              onClick={onDone}
            >
              <Check className={proposed ? 'size-4' : 'size-5'} />
              {proposed && 'Done'}
            </button>
          )
        )}
        <MenuButton items={menu} className="text-foreground h-9 w-10 rounded-full after:-inset-1 [&_svg]:size-5" />
      </div>
    </header>
  )
}

// What its name opens, in a few words.
function holds(side: SideOf): string {
  const made = side.made.filter((m) => m.visible && m.result.type !== 'device').length
  const parts = [side.needs.length && `${side.needs.length} waiting`, side.under && 'Threads', side.doc && 'Doc', made && (made === 1 ? '1 result' : `${made} results`)].filter(Boolean)
  return parts.join(' · ') || 'Device'
}
