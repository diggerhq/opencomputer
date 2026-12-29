import { useState } from 'react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useSurface, useThread } from '../hooks'
import { MenuItems, type MenuItem } from '../ui/MenuButton'
import { botItem, deleteAsk, doneLabel, forLife, keepItem, markDone, mayBeBot } from '../ui/thread-acts'
import { useConfirm } from '../ui/use-confirm'
import { useHold } from './hold'

// A thread's row held under the finger (work 195): what is done with it, without opening it.

const ROW = '[data-slot=surface-list] [data-nav^="thread:"]'

type Held = { id: string; top: number; left: number; width: number; height: number }

export function PhoneRowMenu() {
  const surface = useSurface()
  const [at, setAt] = useState<Held | null>(null)
  const [open, setOpen] = useState(false)
  const [confirm, dialog] = useConfirm()
  const thread = useThread(at?.id ?? null)

  useHold(ROW, (row) => {
    const { top, left, width, height } = row.getBoundingClientRect()
    surface.host.tick?.()
    setAt({ id: row.dataset.nav!.slice('thread:'.length), top, left, width, height })
    setOpen(true)
  })

  const items = (): MenuItem[] => {
    if (!thread) return []
    const final = forLife(thread)
    const list: MenuItem[] = []
    if (thread.shared) {
      if (surface.canLink) list.push({ label: 'Copy link', onSelect: () => surface.copyLink({ thread: thread.id }) })
      return list
    }
    if (!thread.done && !thread.earlier) list.push({ label: doneLabel(surface, thread), onSelect: () => markDone(surface, thread, confirm) })
    else if (!final) list.push({ label: 'Bring back', onSelect: () => surface.reopen(thread.id) })
    if (mayBeBot(surface, thread)) list.push(botItem(surface, thread))
    const keep = keepItem(surface, thread)
    if (keep) list.push(keep)
    if (surface.canLink) list.push({ label: 'Copy link', onSelect: () => surface.copyLink({ thread: thread.id }) })
    if (!final) list.push('sep', { label: 'Delete', danger: true, onSelect: () => confirm(deleteAsk(surface, thread)) })
    return list
  }

  return (
    <>
      {dialog}
      <DropdownMenu open={open && !!thread} onOpenChange={setOpen}>
        {/* Where the row is, marked as the one held. */}
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            className="bg-foreground/8 pointer-events-none fixed z-chrome rounded-md opacity-0 transition-opacity duration-150 data-[state=open]:opacity-100"
            style={at ? { top: at.top, left: at.left, width: at.width, height: at.height } : undefined}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" collisionPadding={8} className="ml-7 w-52" aria-label={thread?.title}>
          <MenuItems items={items()} />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
