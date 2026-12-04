import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface, useTrack } from '../hooks'
import { I } from './icons'
import { HD, IN, LEFT } from './pane-classes'
import { BackToList } from './BackToList'
import { useConfirm } from './use-confirm'
import { MenuButton, type MenuItem } from './MenuButton'
import { Mk } from './Mark'
import { TrackActivity } from './TrackActivity'
import { TrackSide } from './TrackSide'
import { Tip } from './Tip'

// The track page (work 155): the track's conversation under a one-row header,
// and beside it the side pane with its Threads, Doc and Results. With one of
// its threads open, the thread takes the side's place and the conversation
// shows alone.

const PHONE = '(max-width: 700px)'

// A header chip: what waits on the person, opening the Threads tab at it.
const CHIP =
  'text-muted-foreground hover:bg-row-hover hover:text-foreground text-meta inline-flex h-6 flex-none items-center gap-1.5 rounded-md px-1.5 whitespace-nowrap tabular-nums outline-none focus-visible:bg-row-hover'

export function TrackPane({ tid }: { tid: string }) {
  const surface = useSurface()
  const track = useTrack(tid)
  const side = useS((s) => s.loc.thread === null)
  const hidden = useS((s) => s.sideHidden)
  const [renaming, setRenaming] = useState(false)
  // On a phone the side pane is a sheet over the conversation, open on demand.
  const [sheet, setSheet] = useState(false)
  const [confirm, dialog] = useConfirm()
  if (!track) return <div className={IN} data-pane="track" />

  const waiting = track.threads.filter((t) => t.mark === 'blocked').length
  const review = track.threads.filter((t) => t.mark === 'ready').length

  // The side pane's Threads, scrolled to a group once it is drawn.
  const threads = (group?: 'blocked' | 'ready') => {
    surface.setTrackTab(tid, 'threads')
    setSheet(true)
    if (group)
      requestAnimationFrame(() =>
        document
          .querySelector(`[aria-label="Side pane"] [data-group="${group}"]`)
          ?.scrollIntoView({ block: 'start', behavior: 'smooth' }),
      )
  }

  const toggle = () => {
    if (window.matchMedia(PHONE).matches) setSheet(true)
    else surface.toggleSide()
  }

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
    <div className="flex h-full min-w-0" data-pane="track">
      {dialog}
      <div className={cn(IN, 'flex-1')}>
        <div className={cn(HD, LEFT)}>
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
              className="min-w-0 shrink-0 truncate text-sm font-semibold select-text max-[700px]:flex-1"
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
          <span
            className="text-muted-foreground min-w-0 flex-1 truncate max-[700px]:hidden"
            title={track.track.stand ?? undefined}
            data-stand={tid}
          >
            {track.track.stand}
          </span>
          {waiting > 0 && (
            <button
              className={cn(
                CHIP,
                'text-status-pending hover:text-status-pending',
              )}
              onClick={() => threads('blocked')}
            >
              <Mk mark="blocked" small />
              {waiting} wait on you
            </button>
          )}
          {review > 0 && (
            <button className={CHIP} onClick={() => threads('ready')}>
              <Mk mark="ready" small />
              {review} to review
            </button>
          )}
          {side && (
            <Tip
              label={
                <>
                  {hidden ? 'Show side pane' : 'Hide side pane'}
                  <Kbd>]</Kbd>
                </>
              }
            >
              <Button
                variant="ghost"
                size="icon-sm"
                className={cn(
                  'text-muted-foreground',
                  !hidden && 'min-[701px]:text-foreground',
                )}
                aria-label={hidden ? 'Show side pane' : 'Hide side pane'}
                onClick={toggle}
              >
                {I.pane}
              </Button>
            </Tip>
          )}
          <MenuButton items={menu} />
        </div>
        <TrackActivity track={track} onThreads={() => threads('blocked')} />
      </div>
      {side && <TrackSide track={track} sheet={sheet} onSheet={setSheet} />}
    </div>
  )
}

// A stable ref, so the field takes focus once, when it appears.
const focus = (el: HTMLElement | null) => {
  el?.focus()
}
