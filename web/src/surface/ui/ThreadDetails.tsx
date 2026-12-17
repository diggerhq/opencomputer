import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useConversation, useSurface, useThread } from '../hooks'
import type { LinesScope } from '../store/transcript'
import { ago } from './day-label'
import { I } from './icons'
import { COMPOSER } from './pane-classes'
import { Composer } from './Composer'
import { Conversation } from './Conversation'
import { Delivered } from './Delivered'
import { useLineActs } from './line-acts'
import { LiveStatus } from './LiveStatus'
import { Mk } from './Mark'
import { Tip } from './Tip'
import { Results } from './SessionView'
import { Proposal } from './ThreadPane'
import { replyTo } from './thread-acts'

// A thread's details in its track's side pane (work 155): where it stands,
// its results, its last few turns with any ask and its buttons, and a reply
// box. "Open full width" goes to the whole thread.

// The turns shown before "Show earlier".
const TURNS = 3

export function ThreadDetails({ sid }: { sid: string }) {
  const surface = useSurface()
  const thread = useThread(sid)
  // The open turn can be running before the feed's session row says so.
  const liveTurn = useConversation(sid).items.some(
    (i) => i.kind === 'work' && !i.settled,
  )
  const lines = useMemo<LinesScope>(
    () => ({ of: 'session', session: sid }),
    [sid],
  )
  const acts = useLineActs(sid)
  if (!thread) return <div className="flex-1" />
  const status = thread.session.status
  const working = status === 'running' || status === 'starting' || liveTurn
  const blocked = thread.mark === 'blocked'
  const state = thread.done
    ? (thread.outcome ?? 'Done')
    : blocked
      ? 'Waiting on you'
      : (thread.waiting ?? (working ? 'Running' : thread.line))

  return (
    <div className="@container flex min-h-0 flex-1 flex-col" data-details={sid}>
      <div className="flex flex-none items-start gap-2 border-b py-2.5 pr-2 pl-4">
        <span className="text-faint flex h-5 w-4 flex-none items-center justify-center">
          {thread.done ? I.check : <Mk mark={thread.mark} />}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="leading-5 font-semibold select-text">
            {thread.title}
          </h2>
          <p className="text-muted-foreground text-meta truncate">
            <span
              className={cn(
                blocked && 'text-status-pending',
                working && !blocked && !thread.waiting && 'text-[var(--live)]',
              )}
            >
              {state}
            </span>
            {state && ' · '}
            {ago(thread.session.lastActiveAt)}
          </p>
        </div>
        {working && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground shrink-0"
            onClick={() => surface.stop(sid)}
          >
            {I.stop}Stop
          </Button>
        )}
        <Tip label="Open full width">
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground shrink-0"
            aria-label="Open full width"
            onClick={() => surface.openThread(sid)}
          >
            {I.expand}
          </Button>
        </Tip>
      </div>
      {thread.results.length > 0 && (
        <Results key={sid} results={thread.results} ring={thread.readyResult} />
      )}
      <Delivered results={thread.results} />
      <Conversation
        sid={sid}
        lines={lines}
        {...acts}
        foot={thread.proposals.map((p) => (
          <Proposal key={p.id} p={p} thread={thread} />
        ))}
        page={TURNS}
        anchor="end"
      />
      <LiveStatus sid={sid} />
      <Composer
        draftKey={`t:${sid}`}
        placeholder={
          working
            ? 'Reply · the agent reads it at its next step'
            : 'Reply in this thread…'
        }
        onSend={replyTo(surface, thread)}
        className={COMPOSER}
      />
    </div>
  )
}
