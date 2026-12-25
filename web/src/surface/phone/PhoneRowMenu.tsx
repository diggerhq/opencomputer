import { useEffect, useState } from 'react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useSurface, useThread } from '../hooks'
import { MenuItems, type MenuItem } from '../ui/MenuButton'
import { deleteAsk, markDone } from '../ui/thread-acts'
import { useConfirm } from '../ui/use-confirm'
import { tick } from './press'

// A thread's row held under the finger (work 195): what is done with it, without opening it. A finger
// has no hover and no right-click, so this is where a row's actions are.

const HOLD_MS = 420
// Further is a scroll or a swipe.
const SLOP = 8
const ROW = '[data-slot=surface-list] [data-nav^="thread:"]'

type Held = { id: string; top: number; left: number; width: number; height: number }

export function PhoneRowMenu() {
  const surface = useSurface()
  const [at, setAt] = useState<Held | null>(null)
  const [open, setOpen] = useState(false)
  const [confirm, dialog] = useConfirm()
  const thread = useThread(at?.id ?? null)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let from: { x: number; y: number } | null = null
    // The finger that opened it is still down: what it does until it lifts is nothing more.
    let fired = false
    const drop = () => {
      clearTimeout(timer)
      from = null
    }
    const start = (e: TouchEvent) => {
      drop()
      fired = false
      const row = e.target instanceof Element ? e.target.closest<HTMLElement>(ROW) : null
      if (!row || e.touches.length > 1) return
      from = { x: e.touches[0].clientX, y: e.touches[0].clientY }
      timer = setTimeout(() => {
        const { top, left, width, height } = row.getBoundingClientRect()
        fired = true
        tick()
        setAt({ id: row.dataset.nav!.slice('thread:'.length), top, left, width, height })
        setOpen(true)
      }, HOLD_MS)
    }
    const eat = (e: TouchEvent) => {
      if (e.cancelable) e.preventDefault()
      e.stopPropagation()
    }
    const move = (e: TouchEvent) => {
      if (fired) return eat(e)
      const t = e.touches[0]
      if (from && Math.hypot(t.clientX - from.x, t.clientY - from.y) > SLOP) drop()
    }
    const end = (e: TouchEvent) => {
      drop()
      // No click: the row is not opened.
      if (fired) eat(e)
      fired = false
    }
    // The system's own menu for a long press.
    const menu = (e: Event) => {
      if (e.target instanceof Element && e.target.closest(ROW)) e.preventDefault()
    }
    const cancel = () => {
      drop()
      fired = false
    }
    document.addEventListener('touchstart', start, { capture: true, passive: true })
    document.addEventListener('touchmove', move, { capture: true, passive: false })
    document.addEventListener('touchend', end, { capture: true })
    document.addEventListener('touchcancel', cancel, { capture: true })
    document.addEventListener('contextmenu', menu)
    return () => {
      drop()
      document.removeEventListener('touchstart', start, { capture: true })
      document.removeEventListener('touchmove', move, { capture: true })
      document.removeEventListener('touchend', end, { capture: true })
      document.removeEventListener('touchcancel', cancel, { capture: true })
      document.removeEventListener('contextmenu', menu)
    }
  }, [])

  const items = (): MenuItem[] => {
    if (!thread) return []
    const list: MenuItem[] = [
      thread.done || thread.earlier
        ? { label: 'Bring back', onSelect: () => surface.reopen(thread.id) }
        : { label: 'Mark done', onSelect: () => markDone(surface, thread, confirm) },
    ]
    if (!thread.done) list.push({ label: thread.keep ? 'Stop keeping' : 'Keep in list', onSelect: () => surface.keep(thread.id, !thread.keep) })
    if (surface.canLink) list.push({ label: 'Copy link', onSelect: () => surface.copyLink({ thread: thread.id }) })
    list.push('sep', { label: 'Delete', danger: true, onSelect: () => confirm(deleteAsk(surface, thread)) })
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
            className="bg-foreground/8 pointer-events-none fixed z-20 rounded-md opacity-0 transition-opacity duration-150 data-[state=open]:opacity-100"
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
