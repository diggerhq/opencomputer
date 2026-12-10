import { useRef } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { SIDE_WIDTH } from '../store/surface-state'
import { DeviceLabel, DevicePanel } from './DevicePanel'
import { I } from './icons'
import { DRAG } from './pane-classes'
import { sideDrag } from './side-drag'
import { Tip } from './Tip'

// A thread's side pane, beside its conversation: today one tab, Device, while
// the thread has a device (DevicePanel). It shares the track pane's width,
// its `]` and its look (TrackSide.tsx); on a phone it is a sheet over the
// conversation, open on demand (`sheet`).

export function ThreadSide({
  device,
  results,
  sheet,
  onSheet,
}: {
  device: ResultRow
  results: ResultRow[]
  sheet: boolean
  onSheet: (open: boolean) => void
}) {
  const surface = useSurface()
  const hidden = useS((s) => s.sideHidden)
  const width = useS((s) => s.sideWidth)
  const pane = useRef<HTMLElement>(null)

  return (
    <>
      {hidden && (
        <div className="bg-sidebar/50 flex w-11 flex-none flex-col items-center gap-1 border-l pt-2.5 max-[700px]:hidden">
          <Tip label="Device" side="left">
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label="Device"
              onClick={() => surface.toggleSide()}
            >
              {I.device}
            </Button>
          </Tip>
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
        data-side="device"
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
            <button
              type="button"
              role="tab"
              aria-selected
              className="text-foreground after:bg-foreground relative flex items-center gap-1.5 px-2 font-medium whitespace-nowrap outline-none after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 focus-visible:underline"
            >
              <DeviceLabel />
            </button>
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
        <DevicePanel device={device} results={results} />
      </aside>
    </>
  )
}
