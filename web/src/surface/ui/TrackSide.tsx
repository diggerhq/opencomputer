import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import type { TrackTab } from '../store/surface-state'
import type { TrackView } from '../store/views'
import { I } from './icons'
import { SidePane, SideTab } from './SidePane'
import { Tip } from './Tip'
import { TrackDoc } from './TrackDoc'
import { TrackResults } from './TrackResults'
import { TrackThreads } from './TrackThreads'
import { ThreadDetails } from './ThreadDetails'
import { Mk } from './Mark'
import { DeviceLabel, DevicePanel } from './DevicePanel'
import { deviceOf } from './device-meta'

// The track page's side pane (work 155): Threads, Doc and Results as tabs,
// then one thread's details and one thread's device as closable tabs, all
// kept per track. The frame, its width and its `]` are SidePane's.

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
  // The thread whose details are open here, while it is still in the track.
  const sid = useS((s) => s.trackThread[tid] ?? null)
  const open =
    track.threads.find((t) => t.id === sid) ??
    track.earlierThreads.find((t) => t.id === sid)
  const dev = useDevice(track)
  const kept = useS((s) => s.trackTab[tid] ?? 'threads')
  const tab =
    (kept === 'thread' && !open) || (kept === 'device' && !dev)
      ? 'threads'
      : kept

  const nthreads = track.threads.filter((t) => !t.done).length
  const nres = [...track.threads, ...track.earlierThreads].reduce(
    (n, t) => n + t.results.length,
    0,
  )
  const waiting = track.threads.some((t) => t.mark === 'blocked')

  const tabs: [TrackTab, string, number][] = [
    ['threads', 'Threads', nthreads],
    ['doc', 'Doc', 0],
    ['results', 'Results', nres],
  ]

  return (
    <SidePane
      name={tab}
      sheet={sheet}
      onSheet={onSheet}
      rail={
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
      }
      tabs={
        <>
          {tabs.map(([id, label, n]) => (
            <SideTab
              key={id}
              on={tab === id}
              onClick={() => surface.setTrackTab(tid, id)}
            >
              {label}
              {n > 0 && (
                <span className="text-faint font-normal tabular-nums">{n}</span>
              )}
            </SideTab>
          ))}
          {(open || dev) && (
            <span className="bg-border mx-1.5 my-3.5 w-px flex-none" />
          )}
          {open && (
            // One slot for a thread's details: opening another replaces it.
            <Closable
              on={tab === 'thread'}
              title={open.title}
              icon={open.done ? I.check : <Mk mark={open.mark} small />}
              label={<span className="max-w-40 truncate">{open.title}</span>}
              closeLabel="Close thread details"
              onOpen={() => surface.setTrackTab(tid, 'thread')}
              onClose={() => surface.closeDetails(tid)}
            />
          )}
          {dev && (
            // And one for a thread's device.
            <Closable
              on={tab === 'device'}
              title={`Device · ${dev.thread.title}`}
              icon={I.device}
              label={<DeviceLabel />}
              closeLabel="Close the device"
              onOpen={() => surface.setTrackTab(tid, 'device')}
              onClose={() => surface.closeDevice(tid)}
            />
          )}
        </>
      }
    >
      {tab === 'device' && dev ? (
        <DevicePanel
          key={dev.thread.id}
          device={dev.device}
          results={dev.thread.results}
        />
      ) : tab === 'thread' && open ? (
        <ThreadDetails key={open.id} sid={open.id} />
      ) : tab === 'doc' ? (
        <TrackDoc key={tid} track={track} />
      ) : tab === 'results' ? (
        <TrackResults track={track} />
      ) : (
        <TrackThreads track={track} />
      )}
    </SidePane>
  )
}

// The device open in the track's side pane, while its thread is in the track
// and has one.
function useDevice(track: TrackView) {
  const sid = useS((s) => s.trackDevice[track.id] ?? null)
  const thread =
    track.threads.find((t) => t.id === sid) ??
    track.earlierThreads.find((t) => t.id === sid)
  const device = thread && deviceOf(thread.results)
  return thread && device ? { thread, device } : null
}

// A closable tab after the fixed ones.
function Closable({
  on,
  title,
  icon,
  label,
  closeLabel,
  onOpen,
  onClose,
}: {
  on: boolean
  title: string
  icon: React.ReactNode
  label: React.ReactNode
  closeLabel: string
  onOpen: () => void
  onClose: () => void
}) {
  return (
    <div
      className={cn(
        'text-muted-foreground hover:text-foreground relative flex min-w-0 items-center',
        on &&
          'text-foreground after:bg-foreground after:absolute after:inset-x-2 after:-bottom-px after:h-0.5',
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={on}
        className={cn(
          'flex min-w-0 items-center gap-1.5 self-stretch pl-2 outline-none focus-visible:underline',
          on && 'font-medium',
        )}
        title={title}
        onClick={onOpen}
      >
        <span className="flex w-3 flex-none justify-center">{icon}</span>
        {label}
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground mr-1 ml-0.5"
        aria-label={closeLabel}
        onClick={onClose}
      >
        {I.x}
      </Button>
    </div>
  )
}
