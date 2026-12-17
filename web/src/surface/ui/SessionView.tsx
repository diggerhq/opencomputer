import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  trackFirstCompletedSessionOnce,
  trackShareOpened,
} from '@/lib/funnel-analytics'
import { useConversation, useS, useSurface, useThread } from '../hooks'
import { mergeable, refusalOf } from '../store/pulls'
import type { LinesScope } from '../store/transcript'
import { Composer } from './Composer'
import { ConnectCard } from './ConnectCard'
import { Conversation } from './Conversation'
import { Delivered } from './Delivered'
import { useLineActs } from './line-acts'
import { LiveStatus } from './LiveStatus'
import { MergeButton } from './MergeButton'
import { COMPOSER, IN } from './pane-classes'
import { ResultIcon } from './ResultIcon'
import { resultDetail, resultTitle } from './result-text'
import { WorkingContext } from './session-working'
import { SettingsPickers } from './SettingsPickers'
import { replyTo } from './thread-acts'

// One session, whatever it belongs to (025 §8.12.2): its results, what it
// delivered, its conversation, its status and its composer. What it belongs
// to is its caller's: the header, the pane beside it, and which structural
// lines its conversation draws.

export interface SessionViewProps {
  sid: string
  // Drawn above the session. It may read useWorking().
  header: ReactNode
  // A pane beside the session.
  side?: ReactNode
  lines: LinesScope
  // Drawn above the conversation's first message.
  head?: ReactNode
  // Today's rows only: the blocks under the last message (a proposal).
  foot?: ReactNode
  // Pinned between the conversation and the box, not scrolled with it (025 §5.5's helpers).
  dock?: ReactNode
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

export function SessionView({
  sid,
  header,
  side,
  lines,
  head,
  foot,
  dock,
}: SessionViewProps) {
  const surface = useSurface()
  const thread = useThread(sid)
  const missing = useS((s) => s.missing[sid] === true)
  const unopened = useS((s) => s.unopened[sid] === true)
  const me = useS((s) => s.me)
  const ownerId = thread?.session.owner.id
  const status = thread?.session.status
  // The open turn can be running before the feed's session row says so.
  const liveTurn = useConversation(sid).items.some(
    (i) => i.kind === 'work' && !i.settled,
  )
  const acts = useLineActs(sid)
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

  const slack = thread.session.origin.slack
  const settings = thread.session.settings
  const working = status === 'running' || status === 'starting' || liveTurn
  const reply = replyTo(surface, thread)

  const pane = (
    <div className={cn(IN, side && 'flex-1')} data-pane="thread">
      <WorkingContext.Provider value={working}>
        {header}
      </WorkingContext.Provider>
      {thread.results.length > 0 && (
        <Results key={sid} results={thread.results} ring={thread.readyResult} />
      )}
      <Delivered results={thread.results} />
      <Conversation sid={sid} lines={lines} {...acts} head={head} foot={foot} />
      <ConnectCard />
      {dock}
      <LiveStatus sid={sid} />
      <Composer
        draftKey={`t:${sid}`}
        placeholder={
          working
            ? 'Reply · the agent reads it at its next step'
            : 'Reply in this thread…'
        }
        onSend={reply}
        className={COMPOSER}
        // A thread from Slack keeps the settings Slack gave it.
        tools={
          !slack && (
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
      {side}
    </div>
  )
}
