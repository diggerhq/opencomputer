import { useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { SIDE_MIN, SIDE_WIDTH, type TrackTab } from '../store/surface-state'
import type { TrackView } from '../store/views'
import { I } from './icons'
import { DRAG } from './pane-classes'
import { Tip } from './Tip'
import { TrackDoc } from './TrackDoc'
import { TrackResults } from './TrackResults'
import { TrackThreads } from './TrackThreads'

// The track page's side pane (work 155): Threads, Doc and Results as tabs,
// the tab kept per track. Docked on the right at a width the person drags
// (double-click resets it), collapsed to a rail with `]`. On a phone it is a
// sheet over the conversation, open on demand (`sheet`).

// The widest the pane is dragged: a share of the track page, leaving the
// conversation at least 22rem (352px). The class below holds the same bounds.
const MAX = 0.6
const MAIN_MIN = 352

export function TrackSide({
  track,
  sheet,
  onSheet,
}: {
  track: TrackView
  sheet: boolean
  onSheet: (open: boolean) => void
}) {
  const surface = useSurface()
  const tid = track.id
  const tab = useS((s) => s.trackTab[tid] ?? 'threads')
  const hidden = useS((s) => s.sideHidden)
  const width = useS((s) => s.sideWidth)
  const pane = useRef<HTMLElement>(null)

  const nthreads = track.threads.filter((t) => !t.done).length
  const nres = [...track.threads, ...track.earlierThreads].reduce(
    (n, t) => n + t.results.length,
    0,
  )
  const waiting = track.threads.some((t) => t.mark === 'blocked')

  // Dragged on the element itself, kept once the drag ends.
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = pane.current
    const row = el?.parentElement
    if (!el || !row || e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    const right = row.getBoundingClientRect().right
    const max = Math.min(row.clientWidth * MAX, row.clientWidth - MAIN_MIN)
    let w = el.offsetWidth
    const move = (m: PointerEvent) => {
      w = Math.min(max, Math.max(SIDE_MIN, right - m.clientX))
      el.style.width = `${w}px`
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      surface.setSideWidth(w)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }

  const tabs: [TrackTab, string, number][] = [
    ['threads', 'Threads', nthreads],
    ['doc', 'Doc', 0],
    ['results', 'Results', nres],
  ]

  return (
    <>
      {hidden && (
        <div className="bg-sidebar/50 flex w-11 flex-none flex-col items-center gap-1 border-l pt-2.5 max-[700px]:hidden">
          <Tip label="Threads" side="left">
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(
                'text-xs tabular-nums',
                waiting ? 'text-status-pending' : 'text-muted-foreground',
              )}
              aria-label="Threads"
              onClick={() => surface.setTrackTab(tid, 'threads')}
            >
              {nthreads}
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
        data-side={tab}
      >
        <div
          className="hover:bg-ring/40 active:bg-ring/60 absolute inset-y-0 -left-0.75 z-10 w-1.5 cursor-col-resize transition-colors max-[700px]:hidden"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the side pane"
          title="Drag to resize; double-click to reset"
          onPointerDown={drag}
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
            {tabs.map(([id, label, n]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={cn(
                  'text-muted-foreground hover:text-foreground relative flex items-center gap-1.5 px-2 whitespace-nowrap outline-none focus-visible:underline',
                  tab === id &&
                    'text-foreground after:bg-foreground font-medium after:absolute after:inset-x-2 after:-bottom-px after:h-0.5',
                )}
                onClick={() => surface.setTrackTab(tid, id)}
              >
                {label}
                {n > 0 && (
                  <span className="text-faint font-normal tabular-nums">
                    {n}
                  </span>
                )}
              </button>
            ))}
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
              {I.x}
            </Button>
          </Tip>
        </div>
        {tab === 'doc' ? (
          <TrackDoc key={tid} track={track} />
        ) : tab === 'results' ? (
          <TrackResults track={track} />
        ) : (
          <TrackThreads track={track} />
        )}
      </aside>
    </>
  )
}
