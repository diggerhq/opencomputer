import { useRef, type ReactNode } from 'react'
import { ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { paneMoves, paneRole, scrimMoves, usePaneFocus } from '../phone/pane'
import { SIDE_WIDTH } from '../store/surface-state'
import { I } from './icons'
import { DRAG } from './pane-classes'
import { sideDrag } from './side-drag'
import { Tip } from './Tip'

/**
 * The column beside a page: its width, its bar, and how it hides. On a phone it slides in from the right over the
 * conversation, as the list does from the left (phone/swipe.ts). `onBack`: what it shows was opened from its
 * sections, and this is the way back to them. `view` names what it shows.
 */
export function SidePane({
  view,
  title,
  sheet,
  onBack,
  children,
}: {
  view: 'device' | 'doc' | 'schedule' | 'call' | 'sections'
  title: ReactNode
  sheet: boolean
  onBack?: () => void
  children: ReactNode
}) {
  const surface = useSurface()
  const phone = useIsPhone()
  const hidden = useS((s) => s.sideHidden)
  const width = useS((s) => s.sideWidth)
  const pane = useRef<HTMLDivElement>(null)
  usePaneFocus(pane, sheet)
  // On a phone it is a dialog, which an `aside` cannot be.
  const Pane = phone ? 'div' : 'aside'
  return (
    <>
      {hidden && (
        <div className="bg-sidebar/50 flex w-11 flex-none flex-col items-center gap-1 border-l pt-2.5 phone:hidden">
          <Tip
            label={
              <>
                Show side column<Kbd>]</Kbd>
              </>
            }
            side="left"
          >
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Show side column"
              onClick={() => surface.toggleSide()}
            >
              {view === 'device' ? I.device : I.pane}
            </Button>
          </Tip>
        </div>
      )}
      {phone && (
        <Pressable type="button" aria-label="Close" data-scrim-of="side" inert={!sheet} className={cn(scrimMoves(sheet), 'z-10')} onClick={() => surface.closePane()} />
      )}
      <Pane
        ref={pane}
        {...paneRole(sheet)}
        data-pane-of="side"
        inert={phone && !sheet}
        style={{ width }}
        className={cn(
          'bg-background relative flex outline-none max-w-[min(60%,calc(100%-22rem))] min-w-0 flex-none flex-col border-l',
          // Placed against the whole screen, past the thread's own inset: it keeps clear of the status bar itself.
          'phone:bg-sidebar phone:absolute phone:inset-y-0 phone:right-0 phone:z-10 phone:border-l-0 phone:pt-[env(safe-area-inset-top)]',
          // What it opens in its place needs the whole screen.
          view === 'sections' ? 'phone:w-[min(19.5rem,86%)]! phone:max-w-full' : 'phone:w-full! phone:max-w-full',
          phone ? paneMoves('side', sheet) : 'phone:hidden',
          hidden && 'wide:hidden',
        )}
        aria-label="Side column"
        data-side={view}
      >
        <div
          className="hover:bg-ring/40 active:bg-ring/60 absolute inset-y-0 -left-0.75 z-10 w-1.5 cursor-col-resize transition-colors phone:hidden"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the side column"
          title="Drag to resize; double-click to reset"
          onPointerDown={(e) => sideDrag(pane, (w) => surface.setSideWidth(w))(e)}
          onDoubleClick={() => surface.setSideWidth(SIDE_WIDTH)}
        />
        <div className={cn('flex h-12 flex-none items-center gap-0.5 pr-2 pl-2.5 select-none', DRAG)}>
          <Button
            variant="ghost"
            size={phone ? 'icon-touch' : 'icon-sm'}
            className={cn('phone:-ml-1.5', !onBack && 'hidden')}
            aria-label="Back"
            onClick={onBack}
          >
            <span className="contents phone:hidden">{I.back}</span>
            <ChevronLeft className="size-5 wide:hidden" />
          </Button>
          <span className={cn('flex min-w-0 flex-1 items-center gap-1.5 truncate px-1 font-medium', onBack && 'phone:pl-0')}>
            {title}
          </span>
          <Tip
            label={
              <>
                Hide side column<Kbd>]</Kbd>
              </>
            }
          >
            <Button
              variant="ghost"
              size="icon-sm"
              className="phone:hidden"
              aria-label="Hide side column"
              onClick={() => surface.toggleSide()}
            >
              {I.pane}
            </Button>
          </Tip>
        </div>
        {children}
      </Pane>
    </>
  )
}
