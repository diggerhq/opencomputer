import type { ReactNode } from 'react'
import { ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { useSurface } from '../hooks'
import type { ThreadView } from '../store/views'
import { MenuButton, type MenuItem } from '../ui/MenuButton'
import { goBack } from './nav'

// A thread's head on a phone (work 195), the wide layout's bar: back, its name, which opens what is
// in it, and what is done with the thread itself, which the wide layout has under the box. Stop is in
// the box (Composer).

export function PhoneThreadHead({ thread, side, onSide, menu, before }: {
  thread: ThreadView
  working: boolean
  // Whether there is something in it to open.
  side: boolean
  onSide: () => void
  menu: () => MenuItem[]
  onDone: () => void
  // Left of Done: a private bot's Publish.
  before?: ReactNode
  // Neither done nor brought back here: another person's chat, or a bot closed for good.
  fixed?: boolean
}) {
  const surface = useSurface()
  const name = <h1 className="text-strong truncate text-phone font-semibold">{thread.title}</h1>
  return (
    <header className="flex h-12 flex-none items-center px-1 select-none">
      <Button variant="ghost" size="icon-touch" aria-label="Back" onClick={() => goBack(surface)}>
        <ChevronLeft className="size-5" />
      </Button>
      {/* Mock 3: back, the name in the middle, and the menu, which has Done and the summary. */}
      <div className="flex min-w-0 flex-1 justify-center">
        {side ? (
          <Pressable type="button" className="focus-visible:focus-ring flex h-11 max-w-full min-w-0 items-center rounded-md px-1 outline-none active:opacity-60" aria-label={`${thread.title}: what is in it`} onClick={onSide}>
            {name}
          </Pressable>
        ) : (
          name
        )}
      </div>
      <div role="group" aria-label="This thread" className="flex flex-none items-center" data-thread-line>
        {before}
        <MenuButton items={menu} className="size-11 after:hidden" />
      </div>
    </header>
  )
}
