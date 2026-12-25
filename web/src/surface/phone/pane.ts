import { cn } from '@/lib/utils'

// What the two panes beside a phone's page share (work 195): how they come in and go. A finger drawn
// sideways moves the same two parts (swipe.ts).
const MOVES = 'duration-250 ease-snappy motion-reduce:transition-none'
// A button on a pane, whose ground is the plain button's own colour in the light theme.
export const ON_PANE = 'bg-row-selected'
export const PANE_WIDTH = 'w-[min(19.5rem,86%)]'
export const paneMoves = (of: 'threads' | 'side', open: boolean) =>
  cn('transition-[translate]', MOVES, !open && (of === 'threads' ? '-translate-x-full' : 'max-[700px]:translate-x-full'))
export const scrimMoves = (open: boolean) => cn('absolute inset-0 bg-black/45 transition-opacity', MOVES, !open && 'pointer-events-none opacity-0')
