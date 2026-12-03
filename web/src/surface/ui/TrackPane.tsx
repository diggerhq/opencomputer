import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface, useTrack } from '../hooks'
import { I } from './icons'
import { HD, IN, LEFT } from './pane-classes'
import { resultTitle } from './result-text'
import { BackToList } from './BackToList'
import { useConfirm } from './use-confirm'
import { MenuButton, type MenuItem } from './MenuButton'
import { TrackActivity } from './TrackActivity'
import { TrackDoc } from './TrackDoc'
import { TrackResults } from './TrackResults'
import { TrackThreads } from './TrackThreads'

// The track pane (S2): name, stand, and one of Activity, Threads, Doc or
// Results.

export function TrackPane({ tid }: { tid: string }) {
  const surface = useSurface()
  const track = useTrack(tid)
  const tab = useS((s) => s.trackTab[tid] ?? 'activity')
  const [renaming, setRenaming] = useState(false)
  const [threadsOpen, setThreadsOpen] = useState(false)
  const [confirm, dialog] = useConfirm()
  const doc = useS((s) => s.rows.doc.get(tid))
  const goal = goalLine(doc?.text ?? '')
  if (!track) return <div className={IN} data-pane="track" />
  const pinned = track.threads
    .map((t) => {
      const ready = t.results.find((r) => r.id === t.readyResult)
      return ready ?? t.results[t.results.length - 1]
    })
    .find(Boolean)

  const nthreads = track.threads.filter((t) => !t.done).length
  const nres = [...track.threads, ...track.earlierThreads].reduce(
    (n, t) => n + t.results.length,
    0,
  )

  const markDone = () => {
    // T11: what is still going is named before it goes with the track.
    const going = track.threads.filter((t) => t.mark)
    if (!going.length) return surface.trackDone(tid)
    confirm({
      title: `Mark "${track.name}" done?`,
      description: `Still going: ${going.map((t) => `${t.title} (${t.word})`).join(', ')}. Anything working is stopped.`,
      confirmLabel: 'Mark done',
      onConfirm: () => surface.trackDone(tid),
    })
  }

  const menu = (): MenuItem[] => [
    { label: 'Rename', onSelect: () => setRenaming(true) },
    ...(track.done
      ? [{ label: 'Reopen', onSelect: () => surface.trackReopen(tid) }]
      : [
          { label: 'Stop all', onSelect: () => surface.stopAll(tid) },
          { label: 'Mark done', onSelect: markDone },
          {
            label: track.keep ? 'Stop keeping open' : 'Keep open',
            onSelect: () => surface.trackKeep(tid, !track.keep),
          },
        ]),
    ...(surface.canLink
      ? [
          {
            label: 'Copy link',
            onSelect: () => surface.copyLink({ track: tid }),
          },
        ]
      : []),
    'sep',
    {
      label: 'Dissolve track',
      onSelect: () =>
        confirm({
          title: `Dissolve "${track.name}"?`,
          description:
            'Its conversation and Doc go; its threads stay, on their own.',
          confirmLabel: 'Dissolve',
          onConfirm: () => surface.dissolve(tid),
        }),
    },
    {
      label: 'Delete',
      danger: true,
      onSelect: () =>
        confirm({
          title: `Delete "${track.name}" for good?`,
          description: 'Its threads are deleted too.',
          confirmLabel: 'Delete',
          destructive: true,
          onConfirm: () => surface.deleteTrack(tid),
        }),
    },
  ]

  return (
    <div className={IN} data-pane="track">
      {dialog}
      <div
        className={cn(
          HD,
          LEFT,
          'h-auto min-h-12 flex-wrap py-1.5 whitespace-normal',
        )}
      >
        <BackToList />
        {renaming ? (
          <input
            className="bg-card border-input -ml-1.5 h-7 max-w-180 min-w-0 flex-1 rounded-md border px-1.5 text-sm font-semibold outline-none"
            ref={focus}
            defaultValue={track.name}
            aria-label="Name"
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => {
              if (e.currentTarget.value.trim() !== track.name)
                surface.renameTrack(tid, e.currentTarget.value)
              setRenaming(false)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
              else if (e.key === 'Escape') {
                // Leaving with the old name saves nothing.
                e.currentTarget.value = track.name
                e.currentTarget.blur()
              }
              e.stopPropagation()
            }}
          />
        ) : (
          <h1
            className="min-w-0 flex-1 truncate text-sm font-semibold select-text"
            onDoubleClick={() => setRenaming(true)}
          >
            {track.name}
          </h1>
        )}
        {track.done && (
          <span className="text-muted-foreground text-meta inline-flex items-center gap-1">
            {I.check}done
          </span>
        )}
        <span className="flex-1" />
        <MenuButton items={menu} />
      </div>
      <div className="border-b px-4 pt-1 pb-2" data-stand={tid}>
        <p className="text-muted-foreground text-meta truncate leading-5">
          {track.track.stand ||
            'A track is one piece of work: a goal, a doc, and the threads that do it.'}
        </p>
        {goal && <p className="truncate text-sm leading-6">{goal}</p>}
        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 shrink-0"
            aria-expanded={threadsOpen}
            onClick={() => setThreadsOpen((v) => !v)}
          >
            Threads{nthreads ? ` · ${nthreads}` : ''}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              'min-h-11 shrink-0',
              tab === 'doc' && 'text-foreground',
            )}
            onClick={() =>
              surface.setTrackTab(tid, tab === 'doc' ? 'activity' : 'doc')
            }
          >
            Doc
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              'min-h-11 shrink-0',
              tab === 'results' && 'text-foreground',
            )}
            onClick={() =>
              surface.setTrackTab(
                tid,
                tab === 'results' ? 'activity' : 'results',
              )
            }
          >
            Results{nres ? ` · ${nres}` : ''}
          </Button>
          {pinned && (
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground min-h-11 min-w-0 truncate px-2 text-left text-sm"
              onClick={() => surface.openResult(pinned)}
            >
              {resultTitle(pinned)}
            </button>
          )}
        </div>
      </div>
      {threadsOpen && tab === 'activity' && (
        <div className="max-h-44 overflow-auto border-b">
          <TrackThreads track={track} />
        </div>
      )}
      {tab === 'doc' ? (
        <TrackDoc key={tid} track={track} />
      ) : tab === 'results' ? (
        <TrackResults track={track} />
      ) : tab === 'threads' ? (
        <TrackThreads track={track} />
      ) : (
        <TrackActivity track={track} />
      )}
    </div>
  )
}

function goalLine(text: string): string {
  const skip = new Set(['goal', 'plan'])
  return (
    text
      .split('\n')
      .map((l) =>
        l
          .replace(/^#+\s*/, '')
          .replace(/^[-*]\s*/, '')
          .trim(),
      )
      .find((l) => l && !skip.has(l.toLowerCase())) ?? ''
  )
}

// A stable ref, so the field takes focus once, when it appears.
const focus = (el: HTMLElement | null) => {
  el?.focus()
}
