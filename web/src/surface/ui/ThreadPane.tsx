import { useMemo, useState } from 'react'
import type { ProposalRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { SlackMark } from '@/components/slack-mark'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import { useList, useS, useSurface, useThread, useTrack } from '../hooks'
import type { Layout } from '../store/surface-state'
import type { LinesScope } from '../store/transcript'
import type { ThreadView } from '../store/views'
import { I } from './icons'
import { ACTS, BLOCK, HD } from './pane-classes'
import { mergeable, pullNumber } from '../store/pulls'
import { useConfirm } from './use-confirm'
import { Rich } from './Rich'
import { Mk } from './Mark'
import { Tip } from './Tip'
import { MenuButton, type MenuItem } from './MenuButton'
import { BackToList } from './BackToList'
import { deviceOf } from './device-meta'
import { useWorking } from './session-working'
import { SessionView } from './SessionView'
import { ThreadSide } from './ThreadSide'

// S3: the thread pane: a session's view under today's header, with the
// thread's proposals under its conversation and its device beside it.

const LAYOUTS: { v: Layout; tip: string }[] = [
  { v: 'L1', tip: 'Thread wide  1' },
  { v: 'L2', tip: 'Track wide  2' },
  { v: 'L3', tip: 'Thread only  3' },
]

function Name({
  thread,
  editing,
  setEditing,
}: {
  thread: ThreadView
  editing: boolean
  setEditing: (on: boolean) => void
}) {
  const surface = useSurface()
  if (!editing)
    return (
      <h1
        className="text-reading min-w-0 flex-1 truncate font-semibold select-text"
        onDoubleClick={() => setEditing(true)}
      >
        {thread.title}
      </h1>
    )
  return (
    <input
      ref={(el) => el?.focus()}
      aria-label="Name"
      // The name's own type, so editing it does not move anything.
      className="text-reading min-w-20 flex-[0_1_320px] bg-transparent p-0 font-semibold outline-none"
      defaultValue={thread.title}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => setEditing(false)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          const title = e.currentTarget.value.trim()
          if (title && title !== thread.title) surface.rename(thread.id, title)
          setEditing(false)
        } else if (e.key === 'Escape') {
          // Escape here leaves the edit, not the pane.
          e.nativeEvent.stopPropagation()
          setEditing(false)
        }
      }}
    />
  )
}

export function Proposal({
  p,
  thread,
}: {
  p: ProposalRow
  thread: ThreadView
}) {
  const surface = useSurface()
  const change = thread.results.find(
    (r) => r.type === 'pr' || r.type === 'changes',
  )
  // Work 118: merging is its own act, not Done. One open pull request that can merge is offered first.
  const pulls = thread.results.filter((r) => mergeable(r))
  const pull = pulls.length === 1 ? pulls[0] : null
  const accept = () => surface.accept(p.id)
  const dismiss = () => surface.dismissProposal(p.id)
  return (
    <div className={BLOCK}>
      <Rich
        text={
          p.what ??
          (p.type === 'done'
            ? 'This looks finished.'
            : p.type === 'move'
              ? 'This belongs with other work.'
              : 'A suggestion.')
        }
      />
      <div className={ACTS}>
        {p.type === 'done' ? (
          <>
            {pull && (
              <Button size="sm" onClick={() => surface.merge(pull.id)}>
                Merge #{pullNumber(pull)}
                <Kbd className="bg-primary-foreground/15 text-primary-foreground">
                  M
                </Kbd>
              </Button>
            )}
            <Button
              size="sm"
              variant={pull ? 'outline' : 'default'}
              onClick={accept}
            >
              Done
              {pull ? (
                <Kbd>E</Kbd>
              ) : (
                <Kbd className="bg-primary-foreground/15 text-primary-foreground">
                  E
                </Kbd>
              )}
            </Button>
            {change && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => surface.openResult(change)}
              >
                Review changes<Kbd>Space</Kbd>
              </Button>
            )}
          </>
        ) : p.type === 'move' ? (
          <>
            <Button size="sm" onClick={accept}>
              Move
            </Button>
            <Button size="sm" variant="outline" onClick={dismiss}>
              Leave it
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" onClick={accept}>
              Accept
            </Button>
            <Button size="sm" variant="outline" onClick={dismiss}>
              Dismiss
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

// The pane's header: the thread's name, where it stands, and what can be done
// with it and its track.
function Header({
  thread,
  sheet,
}: {
  thread: ThreadView
  sheet: (open: boolean) => void
}) {
  const surface = useSurface()
  const sid = thread.id
  const trackId = thread.trackId ?? null
  const track = useTrack(trackId)
  const tracks = useList().tracks
  const layout = useS((s) => (trackId ? (s.layout[trackId] ?? 'L1') : null))
  // Whose name is being edited, so moving to another thread ends the edit.
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirm, dialog] = useConfirm()
  const me = useS((s) => s.me)
  const working = useWorking()
  // A thread opened by link may be someone else's: say whose.
  const owner =
    thread.session.owner.id === me ? null : thread.session.owner.name
  const slack = thread.session.origin.slack
  const device = deviceOf(thread.results)
  const side = device && !trackId

  const menu = (): MenuItem[] => {
    const others = tracks.filter((k) => k.id !== trackId)
    const items: MenuItem[] = [
      { label: 'Rename', onSelect: () => setRenaming(sid) },
    ]
    if (!trackId && !thread.done)
      items.push({
        label: 'Start a track',
        onSelect: () => surface.trackIt(sid),
      })
    if (others.length)
      items.push({
        label: 'Move to a track',
        items: others.map((k) => ({
          label: k.name,
          onSelect: () => surface.place(sid, k.id),
        })),
      })
    if (trackId)
      items.push({
        label: 'Take out of track',
        onSelect: () => surface.place(sid, null),
      })
    if (!thread.done)
      items.push({
        label: 'Mark done',
        onSelect: () => {
          if (thread.mark !== 'blocked') return surface.done(sid)
          confirm({
            title: `"${thread.title}" is waiting on you`,
            description: 'Mark it done anyway?',
            confirmLabel: 'Mark done',
            onConfirm: () => surface.done(sid),
          })
        },
      })
    if (thread.done || thread.earlier)
      items.push({ label: 'Bring back', onSelect: () => surface.reopen(sid) })
    if (!thread.done)
      items.push({
        label: thread.keep ? 'Stop keeping' : 'Keep in list',
        onSelect: () => surface.keep(sid, !thread.keep),
      })
    if (surface.canLink)
      items.push({
        label: 'Copy link',
        onSelect: () => surface.copyLink({ thread: sid }),
      })
    items.push('sep', {
      label: 'Delete',
      danger: true,
      onSelect: () =>
        confirm({
          title: `Delete "${thread.title}"?`,
          description: 'This cannot be undone.',
          confirmLabel: 'Delete',
          destructive: true,
          onConfirm: () => surface.deleteThread(sid),
        }),
    })
    return items
  }

  return (
    <>
      {dialog}
      <div
        className={cn(
          HD,
          'h-auto min-h-12 flex-wrap whitespace-normal',
          // Room for the list's button, which a phone hides (BackToList stands in).
          'in-data-[list=hidden]:in-data-[mode=t]:pl-12 max-[960px]:in-data-[list=hidden]:pl-12 max-[700px]:in-data-[list=hidden]:pl-4',
        )}
      >
        <BackToList />
        <Name
          thread={thread}
          editing={renaming === sid}
          setEditing={(on) => setRenaming(on ? sid : null)}
        />
        <span className="text-muted-foreground text-meta truncate select-text max-[700px]:hidden">
          {thread.done ? (
            <span className="inline-flex items-center gap-1">
              {I.check}
              {thread.outcome ?? 'done'}
            </span>
          ) : thread.waiting ? (
            thread.waiting
          ) : working ? (
            <span className="inline-flex items-center gap-1.5 text-[var(--live)]">
              <Mk mark="working" small />
              Running
            </span>
          ) : track && layout === 'L3' ? (
            `in ${track.name}`
          ) : (
            ''
          )}
          {owner &&
            (thread.done ||
            thread.waiting ||
            working ||
            (track && layout === 'L3')
              ? ` · ${owner}`
              : owner)}
        </span>
        <span className="flex-1 max-[700px]:hidden" />
        {slack?.url && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={() => surface.openExternal(slack.url!)}
          >
            <SlackMark className="size-3.5" />
            Open in Slack
          </Button>
        )}
        {working && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground min-h-11 shrink-0"
            onClick={() => surface.stop(sid)}
          >
            {I.stop}Stop
          </Button>
        )}
        {!trackId && !thread.done && (
          <Tip label="Puts this thread in a new track: a goal, a shared doc, and room for more threads.  T">
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 max-[700px]:hidden"
              onClick={() => surface.trackIt(sid)}
            >
              {I.track}Start a track
            </Button>
          </Tip>
        )}
        {trackId && (
          <ToggleGroup
            type="single"
            size="sm"
            className="max-[960px]:hidden"
            value={layout ?? 'L1'}
            onValueChange={(v) => v && surface.setLayout(trackId, v as Layout)}
          >
            {LAYOUTS.map((l) => (
              <Tip key={l.v} label={l.tip}>
                <ToggleGroupItem
                  value={l.v}
                  aria-label={l.tip}
                  className="text-muted-foreground data-[state=on]:text-foreground px-2"
                >
                  {I[l.v]}
                </ToggleGroupItem>
              </Tip>
            ))}
          </ToggleGroup>
        )}
        {device && (
          <Tip label="Device">
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn(
                'text-muted-foreground',
                side && 'min-[701px]:hidden',
              )}
              aria-label="Device"
              onClick={() => (side ? sheet(true) : surface.openResult(device))}
            >
              {I.device}
            </Button>
          </Tip>
        )}
        <MenuButton items={menu} />
      </div>
    </>
  )
}

export function ThreadPane({ sid }: { sid: string }) {
  const thread = useThread(sid)
  // On a phone the side pane is a sheet over the conversation, open on demand.
  const [sheet, setSheet] = useState(false)
  const lines = useMemo<LinesScope>(
    () => ({ of: 'session', session: sid }),
    [sid],
  )
  if (!thread) return <SessionView sid={sid} header={null} lines={lines} />
  const device = deviceOf(thread.results)
  // In a track the device is a tab of the track's side pane (TrackSide), so
  // the page stays two panes; a thread on its own has its own side pane.
  const side = device && !thread.trackId
  return (
    <SessionView
      sid={sid}
      header={<Header thread={thread} sheet={setSheet} />}
      side={
        side && (
          <ThreadSide
            device={device}
            results={thread.results}
            sheet={sheet}
            onSheet={setSheet}
          />
        )
      }
      lines={lines}
      foot={thread.proposals.map((p) => (
        <Proposal key={p.id} p={p} thread={thread} />
      ))}
    />
  )
}
