import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { THREAD_DEPTH_MAX, derive, type NeedRow, type ProposalRow, type ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { SlackMark } from '@/components/slack-mark'
import { cn } from '@/lib/utils'
import { useConversation, useS, useSurface, useThread } from '../hooks'
import { ixOf, type ThreadView } from '../store/views'
import { I } from './icons'
import { ACTS, BLOCK, COMPOSER, HD, IN } from './pane-classes'
import { mergeable, pullNumber, refusalOf } from '../store/pulls'
import { resultDetail, resultTitle } from './result-text'
import { useConfirm } from './use-confirm'
import { MergeButton } from './MergeButton'
import { ResultIcon } from './ResultIcon'
import { Rich } from './Rich'
import { Mk } from './Mark'
import { Tip } from './Tip'
import { Composer } from './Composer'
import { ToPicker, type To } from './ToPicker'
import { MenuButton, type MenuItem } from './MenuButton'
import { BackToList } from './BackToList'
import { ConnectCard } from './ConnectCard'
import { Conversation } from './Conversation'
import { LiveStatus } from './LiveStatus'
import { Delivered } from './Delivered'
import { deleteAsk, doneAsk, replyTo } from './thread-acts'
import { InspectLink } from './InspectLink'
import { SettingsPickers } from './SettingsPickers'
import { deviceOf } from './device-meta'
import { sideOf } from './side-of'
import { ThreadSide } from './ThreadSide'
import {
  trackFirstCompletedSessionOnce,
  trackShareOpened,
} from '@/lib/funnel-analytics'

// S3: the thread pane.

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

// A need the agent raised (design 026 5.2), where the conversation ends: its question, its options
// (the recommended one first in weight), and what waits on it. A typed reply answers it too.
export function NeedBlock({ need }: { need: NeedRow }) {
  const surface = useSurface()
  const options = need.options ?? []
  return (
    <div className={cn(BLOCK, 'border-status-pending/40')} data-need={need.id}>
      <div className="flex items-start gap-2">
        <Mk mark="needs" small className="mt-1.5" />
        <div className="min-w-0 flex-1">
          <Rich text={need.what} />
          {need.holds && (
            <p className="text-muted-foreground text-meta mt-1">
              Until it is answered, {need.holds} waits.
            </p>
          )}
        </div>
      </div>
      {options.length > 0 && (
        <div className={ACTS}>
          {options.map((o, i) => (
            <Button
              key={i}
              size="sm"
              variant={need.recommend === i ? 'default' : 'outline'}
              title={o.then ?? undefined}
              onClick={() => surface.answerNeed(need.id, { option: i })}
            >
              {o.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}

// The thread's results, two rows of them; the rest behind "+N more".
export function Results({
  results,
  ring,
}: {
  results: ResultRow[]
  ring: string | null
}) {
  const surface = useSurface()
  const unmerged = useS((s) => s.unmerged)
  const ref = useRef<HTMLDivElement>(null)
  const [all, setAll] = useState(false)
  // How many sit below the two rows shown.
  const [hidden, setHidden] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const count = () => {
      const below = [
        ...el.querySelectorAll<HTMLElement>('[data-result]'),
      ].filter((b) => b.offsetTop >= el.clientHeight).length
      setHidden(below)
    }
    count()
    const seen = new ResizeObserver(count)
    seen.observe(el)
    return () => seen.disconnect()
  }, [results, all])
  return (
    <div className="relative flex-none border-b">
      <div
        ref={ref}
        className={cn(
          'relative flex flex-wrap gap-2 px-4 py-2',
          all ? 'max-h-60 overflow-y-auto' : 'max-h-[73px] overflow-hidden',
        )}
      >
        {results.map((r) => {
          const why = refusalOf(r, unmerged)
          const detail = why ? `not merged: ${why}` : resultDetail(r)
          const merge = mergeable(r)
          return (
            // One chip: the result, and where it can merge, a segment that merges it (work 118).
            <span key={r.id} data-result className="inline-flex max-w-full">
              <Button
                variant="secondary"
                size="xs"
                className={cn('min-w-0 font-normal', merge && 'rounded-r-none')}
                onClick={() => surface.openResult(r)}
              >
                <ResultIcon result={r} ring={ring === r.id} />
                <span className="truncate">{resultTitle(r)}</span>
                {detail && (
                  <small
                    className={cn(
                      'text-muted-foreground text-xs tabular-nums @max-[560px]:hidden',
                      why && 'text-status-pending',
                    )}
                  >
                    {detail}
                  </small>
                )}
              </Button>
              <MergeButton
                result={r}
                className="border-background rounded-l-none border-l"
              />
            </span>
          )
        })}
        {all && (
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground font-normal"
            onClick={() => setAll(false)}
          >
            Less
          </Button>
        )}
      </div>
      {!all && hidden > 0 && (
        <Button
          variant="secondary"
          size="xs"
          data-more
          className="absolute right-4 bottom-2 font-normal shadow-sm"
          onClick={() => setAll(true)}
        >
          +{hidden} more
        </Button>
      )}
    </div>
  )
}

export function ThreadPane({ sid }: { sid: string }) {
  const surface = useSurface()
  const thread = useThread(sid)
  // Whose name is being edited, so moving to another thread ends the edit.
  const [renaming, setRenaming] = useState<string | null>(null)
  // Where the box sends, when not to this thread.
  const [to, setTo] = useState<{ sid: string; to: To } | null>(null)
  const [confirm, dialog] = useConfirm()
  // On a phone the side pane is a sheet over the conversation, open on demand.
  const [sheet, setSheet] = useState(false)
  const missing = useS((s) => s.missing[sid] === true)
  const sideHidden = useS((s) => s.sideHidden)
  const rows = useS((s) => s.rows)
  const sideInfo = useMemo(
    () => (thread ? sideOf(rows, thread, deviceOf(thread.results) ?? null) : null),
    [rows, thread],
  )
  // Where it sits: the threads above it, the top one first.
  const path = useMemo(
    () => derive.ancestorsOf(ixOf(rows), sid).reverse().map((a) => ({ id: a.id, title: rows.session.get(a.id)?.title || 'New thread' })),
    [rows, sid],
  )
  const unopened = useS((s) => s.unopened[sid] === true)
  const me = useS((s) => s.me)
  // Where the person arrived in this thread (a need's call, a note's line): Inspect opens there.
  const arrived = useS((s) => (s.arrive?.sid === sid ? s.arrive : null))
  const ownerId = thread?.session.owner.id
  const status = thread?.session.status
  // The open turn can be running before the feed's session row says so.
  const liveTurn = useConversation(sid).items.some(
    (i) => i.kind === 'work' && !i.settled,
  )
  const finished =
    !!thread &&
    status !== 'running' &&
    status !== 'starting' &&
    Boolean(thread.session.lastText || thread.session.lastTurn)

  useEffect(() => {
    if (!me || !ownerId) return
    if (ownerId === me) {
      if (finished) trackFirstCompletedSessionOnce({ sessionId: sid })
      return
    }
    trackShareOpened(sid)
  }, [finished, ownerId, me, sid])

  if (!thread && missing)
    return (
      <div
        className={cn(IN, 'items-center justify-center')}
        data-pane="thread"
        data-missing
      >
        <p className="text-muted-foreground text-sm">
          This thread was not found.
        </p>
      </div>
    )
  if (!thread && unopened)
    return (
      <div
        className={cn(IN, 'items-center justify-center gap-3')}
        data-pane="thread"
        data-unopened
      >
        <p className="text-muted-foreground text-sm">
          Could not open this thread.
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => surface.retryThread(sid)}
        >
          Try again
        </Button>
      </div>
    )
  if (!thread) return <div className={IN} data-pane="thread" />

  // A thread opened by link may be someone else's: say whose.
  const owner =
    thread.session.owner.id === me ? null : thread.session.owner.name
  const slack = thread.session.origin.slack
  const settings = thread.session.settings
  const working = status === 'running' || status === 'starting' || liveTurn

  const reply = replyTo(surface, thread)
  const elsewhere = to?.sid === sid ? to.to : null
  const side = sideInfo

  const menu = (): MenuItem[] => {
    const items: MenuItem[] = [
      { label: 'Rename', onSelect: () => setRenaming(sid) },
    ]
    const targets = surface.targets(sid)
    if (targets.length)
      items.push({
        label: 'Move under',
        items: targets.map((t) => ({
          label: t.title,
          onSelect: () => surface.place(sid, t.id),
        })),
      })
    if (thread.parent)
      items.push({
        label: 'Move out',
        onSelect: () => surface.place(sid, null),
      })
    if (!thread.done)
      items.push({
        label: 'Mark done',
        onSelect: () => {
          const ask = doneAsk(surface, thread)
          if (ask) confirm(ask)
          else surface.done(sid)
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
    if (surface.host.inspect)
      items.push({
        label: 'Open in Inspect',
        onSelect: () => surface.host.inspect?.(sid, { call: arrived?.call, seq: arrived?.at }),
      })
    items.push('sep', {
      label: 'Delete',
      danger: true,
      onSelect: () => confirm(deleteAsk(surface, thread)),
    })
    return items
  }

  const pane = (
    <div className={cn(IN, side && 'flex-1')} data-pane="thread">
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
        {path.length > 0 && (
          // Part of: the threads above it, each a way back up.
          <nav aria-label="Part of" className="text-muted-foreground text-meta flex min-w-0 flex-none items-center gap-0.5 max-[700px]:hidden">
            {path.map((a) => (
              <span key={a.id} className="flex min-w-0 items-center gap-0.5">
                <button
                  type="button"
                  className="hover:text-foreground focus-visible:focus-ring max-w-40 truncate rounded-sm outline-none"
                  onClick={() => surface.openThread(a.id)}
                >
                  {a.title}
                </button>
                <span aria-hidden className="text-faint">›</span>
              </span>
            ))}
          </nav>
        )}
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
          ) : (
            ''
          )}
          {owner &&
            (thread.done ||
            thread.waiting ||
            working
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
        {side && (
          <Tip label={side.device && !side.under && !side.doc ? 'Device' : 'Side column'}>
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground min-[701px]:hidden"
              aria-label="Side column"
              onClick={() => setSheet(true)}
            >
              {side.device && !side.under && !side.doc ? I.device : I.pane}
            </Button>
          </Tip>
        )}
        <InspectLink sid={sid} call={arrived?.call} seq={arrived?.at} />
        <MenuButton items={menu} />
      </div>
      {thread.results.length > 0 && (
        // With the side column open, what it made is listed there.
        <div className={cn(side && !sideHidden && 'min-[701px]:hidden')}>
          <Results key={sid} results={thread.results} ring={thread.finish ? (thread.results[thread.results.length - 1]?.id ?? null) : null} />
        </div>
      )}
      <Delivered results={thread.results} />
      <Conversation sid={sid}>
        {thread.needs.map((n) => (
          <NeedBlock key={n.id} need={n} />
        ))}
        {thread.proposals.map((p) => (
          <Proposal key={p.id} p={p} thread={thread} />
        ))}
      </Conversation>
      <ConnectCard />
      <LiveStatus sid={sid} />
      <Composer
        draftKey={`t:${sid}`}
        placeholder={
          elsewhere
            ? elsewhere.kind === 'new' ? 'What should the new thread do?' : `Tell ${elsewhere.title}…`
            : thread.needs.length
            ? thread.needs.length > 1
              ? 'Answer, in your own words: it goes to every question above'
              : 'Answer in your own words…'
            : working
              ? 'Reply · the agent reads it at its next step'
              : 'Reply in this thread…'
        }
        onSend={(text, e) => {
          if (!elsewhere) return reply(text, e)
          surface.sendTo(sid, elsewhere, text)
          // The next message is this thread's again.
          setTo(null)
        }}
        className={COMPOSER}
        to={
          <ToPicker
            thread={thread}
            value={elsewhere}
            onChange={(t) => setTo(t && { sid, to: t })}
            onPicked={() => document.querySelector<HTMLElement>(`[data-draft="t:${sid}"]`)?.focus()}
            canNest={thread.depth < THREAD_DEPTH_MAX}
          />
        }
        // A thread from Slack keeps the settings Slack gave it.
        tools={
          !slack && !elsewhere && (
            <SettingsPickers
              value={{
                model: settings.model ?? undefined,
                effort: settings.effort ?? undefined,
              }}
              onChange={(p) => surface.setSettings(sid, p)}
            />
          )
        }
      />
    </div>
  )
  if (!side) return pane
  return (
    <div className="flex h-full min-w-0" data-pane-row="thread">
      {pane}
      <ThreadSide thread={thread} side={side} sheet={sheet} onSheet={setSheet} />
    </div>
  )
}
