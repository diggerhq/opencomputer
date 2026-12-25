import { Check, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import type { ThreadView } from '../store/views'
import { I } from '../ui/icons'
import { MenuButton, type MenuItem } from '../ui/MenuButton'
import { goBack } from './nav'
import { ACT } from './press'

// A thread's head on a phone (work 195), the wide layout's bar: back, its name, which opens what is
// in it, and what is done with the thread itself, which the wide layout has under the box. Stop is in
// the box (Composer).

export function PhoneThreadHead({ thread, working, side, onSide, menu, onDone }: {
  thread: ThreadView
  working: boolean
  // Whether there is something in it to open.
  side: boolean
  onSide: () => void
  menu: () => MenuItem[]
  onDone: () => void
}) {
  const surface = useSurface()
  const proposed = !thread.done && !working && thread.proposals.some((p) => p.type === 'done')
  const name = <h1 className="text-strong text-reading truncate font-medium">{thread.title}</h1>
  return (
    <header className="flex h-12 flex-none items-center px-1 select-none">
      <Button variant="ghost" className="text-muted-foreground size-11" aria-label="Back" onClick={() => goBack(surface)}>
        <ChevronLeft className="size-5" />
      </Button>
      <div className="flex min-w-0 flex-1">
        {side ? (
          <button type="button" className="focus-visible:focus-ring flex h-11 max-w-full min-w-0 items-center gap-1 rounded-md pr-2 text-left outline-none active:opacity-60" aria-label={`${thread.title}: what is in it`} onClick={onSide}>
            {name}
            <ChevronRight className="text-faint size-3.5 flex-none" />
          </button>
        ) : (
          name
        )}
      </div>
      <div role="group" aria-label="This thread" className="flex flex-none items-center" data-thread-line>
        {thread.done ? (
          <Button variant="ghost" className={ACT} onClick={() => surface.reopen(thread.id)}>
            {I.reopen}Bring back
          </Button>
        ) : proposed ? (
          <Button className={ACT} onClick={onDone}>
            Done
          </Button>
        ) : (
          // While it works, Done would stop it too: it is in the menu.
          !working && (
            <Button variant="ghost" className="text-muted-foreground size-11" aria-label="Done" onClick={onDone}>
              <Check className="size-[1.125rem]" />
            </Button>
          )
        )}
        <MenuButton items={menu} className="size-11 after:hidden" />
      </div>
    </header>
  )
}
