import { useEffect, type RefObject } from 'react'
import { cn } from '@/lib/utils'

// What the two panes beside a phone's page share (work 195): how they come in and go. A finger drawn
// sideways moves the same two parts (swipe.ts).
const MOVES = 'duration-250 ease-snappy motion-reduce:transition-none'
// A button on a pane, whose ground is the plain button's own colour in the light theme.
export const ON_PANE = 'bg-row-selected'
export const PANE_WIDTH = 'w-[min(19.5rem,86%)]'
export const paneMoves = (of: 'threads' | 'side', open: boolean) =>
  cn('transition-[translate]', MOVES, !open && (of === 'threads' ? '-translate-x-full' : 'phone:translate-x-full'))
export const scrimMoves = (open: boolean) => cn('absolute inset-0 bg-scrim transition-opacity', MOVES, !open && 'pointer-events-none opacity-0')

/**
 * What a pane is to a screen reader while it is in: a dialog, over a page that is `inert`. Not
 * `aria-modal`: the way out beside it, its scrim, is not inside it.
 */
export const paneRole = (open: boolean) => (open ? ({ role: 'dialog', tabIndex: -1 } as const) : undefined)

/**
 * The focus goes into a pane as it comes in, and back to what opened it as it goes. It is never taken
 * from anywhere else: a thread or a box the pane led to has it by then. No keyboard comes up for it.
 */
export function usePaneFocus(ref: RefObject<HTMLElement | null>, open: boolean) {
  useEffect(() => {
    const pane = ref.current
    if (!open || !pane) return
    const was = document.activeElement
    if (!pane.contains(was)) pane.focus({ preventScroll: true })
    return () => {
      const now = document.activeElement
      if (now && now !== document.body && !pane.contains(now)) return
      if (was instanceof HTMLElement && was.matches('button') && was.isConnected) was.focus({ preventScroll: true })
      else if (now instanceof HTMLElement) now.blur()
    }
  }, [ref, open])
}
