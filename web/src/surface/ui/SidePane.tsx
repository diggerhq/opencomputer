import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { SIDE_WIDTH } from '../store/surface-state'
import { I } from './icons'
import { DRAG } from './pane-classes'
import { sideDrag } from './side-drag'
import { Tip } from './Tip'

// The frame of a pane beside a conversation (025 §8.12.1): docked on the
// right at a width the person drags (double-click resets it), collapsed to a
// rail with `]`. On a phone it is a sheet over the conversation, open on
// demand (`sheet`). Width and hidden are the surface's, one for every pane.
// What it holds is its caller's: the tabs, the body, and what the rail shows.

export function SidePane({
  name,
  rail,
  tabs,
  sheet,
  onSheet,
  children,
}: {
  // Which of its caller's bodies is showing (`data-side`).
  name: string
  // What the rail shows while the pane is collapsed.
  rail: ReactNode
  // The tabs in the top bar: SideTab, or the caller's own.
  tabs: ReactNode
  sheet: boolean
  onSheet: (open: boolean) => void
  children: ReactNode
}) {
  const surface = useSurface()
  const hidden = useS((s) => s.sideHidden)
  const width = useS((s) => s.sideWidth)
  const pane = useRef<HTMLElement>(null)

  return (
    <>
      {hidden && (
        <div className="bg-sidebar/50 flex w-11 flex-none flex-col items-center gap-1 border-l pt-2.5 max-[700px]:hidden">
          {rail}
        </div>
      )}
      <aside
        ref={pane}
        style={{ width }}
        className={cn(
          'bg-background relative flex max-w-[min(60%,calc(100%-22rem))] min-w-0 flex-none flex-col border-l',
          'max-[700px]:absolute max-[700px]:inset-0 max-[700px]:z-10 max-[700px]:w-full! max-[700px]:max-w-full max-[700px]:border-l-0',
          hidden && 'min-[701px]:hidden',
          !sheet && 'max-[700px]:hidden',
        )}
        aria-label="Side pane"
        data-side={name}
      >
        <div
          className="hover:bg-ring/40 active:bg-ring/60 absolute inset-y-0 -left-0.75 z-10 w-1.5 cursor-col-resize transition-colors max-[700px]:hidden"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the side pane"
          title="Drag to resize; double-click to reset"
          onPointerDown={(e) =>
            sideDrag(pane, (w) => surface.setSideWidth(w))(e)
          }
          onDoubleClick={() => surface.setSideWidth(SIDE_WIDTH)}
        />
        <div
          className={cn(
            'flex h-12 flex-none items-stretch gap-0.5 border-b pr-2 pl-2.5 select-none',
            DRAG,
          )}
        >
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground self-center min-[701px]:hidden"
            aria-label="Back to the conversation"
            onClick={() => onSheet(false)}
          >
            {I.back}
          </Button>
          <div className="flex min-w-0 items-stretch" role="tablist">
            {tabs}
          </div>
          <span className="flex-1" />
          <Tip
            label={
              <>
                Hide side pane<Kbd>]</Kbd>
              </>
            }
          >
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground self-center max-[700px]:hidden"
              aria-label="Hide side pane"
              onClick={() => surface.toggleSide()}
            >
              {I.pane}
            </Button>
          </Tip>
        </div>
        {children}
      </aside>
    </>
  )
}

// A tab of the pane's top bar.
export function SideTab({
  on,
  onClick,
  children,
}: {
  on: boolean
  onClick?: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={on}
      className={cn(
        'text-muted-foreground hover:text-foreground relative flex items-center gap-1.5 px-2 whitespace-nowrap outline-none focus-visible:underline',
        on &&
          'text-foreground after:bg-foreground font-medium after:absolute after:inset-x-2 after:-bottom-px after:h-0.5',
      )}
      onClick={onClick}
    >
      {children}
    </button>
  )
}
