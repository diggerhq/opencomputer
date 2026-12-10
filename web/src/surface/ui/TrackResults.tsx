import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import type { ThreadView, TrackView } from '../store/views'
import { MEASURE } from './pane-classes'
import { MergeButton } from './MergeButton'
import { resultDetail, resultTitle } from './result-text'
import { ResultIcon } from './ResultIcon'

// What the track's threads produced (R18), by thread, then earlier ones.

// A clickable row in the pane: quiet until hovered or focused.
const ROW =
  'hover:bg-accent focus-visible:bg-accent rounded-md outline-none transition-colors'

const RG = 'text-muted-foreground mt-3 mb-1 text-meta font-medium'

export function TrackResults({ track }: { track: TrackView }) {
  const surface = useSurface()
  const withRes = track.threads.filter((t) => t.results.length)
  const past = track.earlierThreads.flatMap((t) => t.results)
  const row = (t: ThreadView | null, r: ThreadView['results'][number]) => (
    <div
      key={r.id}
      className={cn(
        ROW,
        '-mx-2 flex h-7 items-center gap-2 px-2 whitespace-nowrap',
        t ? 'text-foreground' : 'text-muted-foreground',
      )}
      data-act="preview"
      role="button"
      tabIndex={0}
      onClick={() => surface.openResult(r)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') surface.openResult(r)
      }}
    >
      <ResultIcon result={r} ring={t?.readyResult === r.id} />
      <span className="min-w-0 truncate">{resultTitle(r)}</span>
      <small className="text-faint ml-auto min-w-0 truncate text-xs tabular-nums">
        {resultDetail(r)}
      </small>
      {t && <MergeButton result={r} className="flex-none" />}
    </div>
  )
  return (
    <div className={cn('flex-1 overflow-auto pt-2 pb-4 *:max-w-180', MEASURE)}>
      {withRes.map((t) => (
        <div key={t.id}>
          <div className={RG}>{t.title}</div>
          {t.results.map((r) => row(t, r))}
        </div>
      ))}
      {past.length > 0 && (
        <div>
          <div className={RG}>Earlier</div>
          {past.map((r) => row(null, r))}
        </div>
      )}
      {!withRes.length && !past.length && (
        <p className="text-muted-foreground text-meta pt-2">
          Nothing yet. Pull requests, previews, and files show up here as the
          threads produce them.
        </p>
      )}
    </div>
  )
}
