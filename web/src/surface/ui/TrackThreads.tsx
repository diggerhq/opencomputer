import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import type { ThreadView, TrackView } from '../store/views'
import { MEASURE } from './pane-classes'
import { GROUP, ThreadRow } from './ThreadRows'

// Its threads by what they need: the person first, then what is ready, then
// what is still going. Done is folded away.
// The header's chips scroll to a group by its `data-group`.
const GROUPS = [
  ['Waiting on you', 'blocked', (t: ThreadView) => t.mark === 'blocked'],
  ['Ready for you', 'ready', (t: ThreadView) => t.mark === 'ready'],
  ['Working', 'working', (t: ThreadView) => t.mark === 'working'],
  ['Quiet', 'quiet', (t: ThreadView) => !t.mark && !t.done],
] as const

const GH =
  'text-muted-foreground mt-4 mb-1.5 flex items-center gap-1.5 text-meta font-medium'

export function TrackThreads({ track }: { track: TrackView }) {
  const surface = useSurface()
  const tid = track.id
  const doneOpen = useS((s) => !!s.trackEarlierOpen[tid])
  const done = [...track.threads.filter((t) => t.done), ...track.earlierThreads]
  const ndone = track.threads.filter((t) => t.done).length + track.earlier
  return (
    <div className={cn('flex-1 overflow-auto pt-1 pb-6 *:max-w-180', MEASURE)}>
      {GROUPS.map(([name, group, test]) => {
        const ts = track.threads.filter(test)
        if (!ts.length) return null
        return (
          <section key={name} data-group={group} className="scroll-mt-2">
            <h3
              className={cn(
                GH,
                name === 'Waiting on you' && 'text-status-pending',
              )}
            >
              {name}
              <span className="text-faint tabular-nums">{ts.length}</span>
            </h3>
            <div className={GROUP}>
              {ts.map((t) => (
                <ThreadRow key={t.id} thread={t} time />
              ))}
            </div>
          </section>
        )
      })}
      {ndone > 0 && (
        <section>
          <button
            className={cn(
              GH,
              'hover:text-muted-foreground outline-none focus-visible:underline',
            )}
            aria-expanded={doneOpen}
            onClick={() => surface.toggleEarlier(tid)}
          >
            <ChevronRight
              className={cn(
                'size-3 transition-transform',
                doneOpen && 'rotate-90',
              )}
            />
            Done
            <span className="tabular-nums">{ndone}</span>
          </button>
          {doneOpen && done.length > 0 && (
            <div className={GROUP}>
              {done.map((t) => (
                <ThreadRow key={t.id} thread={t} time />
              ))}
            </div>
          )}
        </section>
      )}
      {!track.threads.length && !ndone && (
        <p className="text-muted-foreground text-meta pt-4">
          No threads yet. Threads this track starts, or that you move into it,
          show up here.
        </p>
      )}
    </div>
  )
}
