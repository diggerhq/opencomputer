import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { GROUP } from './pane-classes'

// The frame under every row that opens something (025 §8.12.1): selection,
// the mark slot, the line, the right edge, the actions, and the group the
// rows sit in. Props only: what a row shows and what opening it does are its
// caller's.

// A group of rows: one border around them, a hairline between.
export function RowGroup({ className, ...rest }: ComponentProps<'div'>) {
  return <div className={cn(GROUP, className)} {...rest} />
}

// Inside the actions nothing opens the row. A chip or a button elsewhere in
// the row takes its own click with own() (row-own.ts).
const kept = {
  onClick: (e: React.MouseEvent) => e.stopPropagation(),
  onKeyDown: (e: React.KeyboardEvent) => e.stopPropagation(),
}

export function Row({
  selected,
  onOpen,
  mark,
  children,
  edge,
  actions,
  below,
  className,
  ...rest
}: {
  selected: boolean
  // A click on the row, or Enter or Space while it has the keyboard.
  onOpen: () => void
  // The mark slot, at the left.
  mark?: ReactNode
  // The line: a title, and what is said beside it.
  children: ReactNode
  // The right edge: chips, a time.
  edge?: ReactNode
  // Shown on hover or while the row has the keyboard; with a coarse pointer,
  // always on the selected row (025 §8.12.8).
  actions?: ReactNode
  // Under the line: what the row grows by (an ask's choices).
  below?: ReactNode
} & Omit<
  ComponentProps<'div'>,
  'children' | 'onClick' | 'onKeyDown' | 'role' | 'tabIndex'
>) {
  return (
    // Buttons cannot sit inside a button, so a row is a div that behaves as one.
    <div
      className={cn(
        'group/row animate-in fade-in-0 cursor-default transition-colors outline-none',
        selected ? 'bg-row-selected' : 'hover:bg-accent focus-visible:bg-accent',
        className,
      )}
      role="button"
      tabIndex={0}
      data-selected={selected || undefined}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      {...rest}
    >
      <div className="flex h-9 items-center gap-2 px-3">
        <span className="text-faint flex w-4 flex-none justify-center">
          {mark}
        </span>
        {children}
        {edge}
        {actions && (
          <span
            className={cn(
              'hidden flex-none items-center gap-1 group-focus-within/row:flex group-hover/row:flex',
              selected && 'pointer-coarse:flex',
            )}
            data-row-actions
            {...kept}
          >
            {actions}
          </span>
        )}
      </div>
      {below}
    </div>
  )
}
