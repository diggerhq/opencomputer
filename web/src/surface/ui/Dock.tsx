import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { formatDuration, type UserItem } from '../store/transcript'
import { Mk } from './Mark'
import { MEASURE } from './pane-classes'
import { Rich } from './Rich'
import { Tip } from './Tip'
import { SLOW_SEND_MS, useLate, useNow } from './use-time'

// What the agent has not read yet (work 134): it waits by the composer, and
// joins the conversation where the agent reads it.

// A waiting message offers to stop the agent once the wait is long enough to
// notice: a step that has run this long may run for minutes.
const LONG_WAIT_MS = 8_000

// Above the composer, in the order sent: each message the agent will read,
// with what it waits on and a way to send it now.
export function Dock({ sid, items }: { sid: string; items: UserItem[] }) {
  const surface = useSurface()
  const now = useNow(items.some((i) => i.behind))
  // One "Send now" for the stack: it stops the turn, and every waiting message goes in.
  const last = items[items.length - 1]
  return (
    <div
      className={cn('flex flex-none flex-col gap-1.5 pt-2', MEASURE)}
      data-dock
    >
      {items.map((item) => (
        <Waiting
          key={item.key}
          item={item}
          now={now}
          action={item === last && item.state !== 'sending'}
          onSendNow={() => surface.stop(sid)}
        />
      ))}
    </div>
  )
}

function Waiting({
  item,
  now,
  action,
  onSendNow,
}: {
  item: UserItem
  now: number
  action: boolean
  onSendNow: () => void
}) {
  const slow = useLate(item.state === 'sending', SLOW_SEND_MS)
  // From when it began waiting: the later of the step's start and its own.
  const waited = item.behind
    ? now - Math.max(Date.parse(item.behind.since), Date.parse(item.at))
    : 0
  const long = waited >= LONG_WAIT_MS
  const status =
    item.state === 'sending'
      ? slow
        ? 'Sending…'
        : 'Sent'
      : item.state === 'queued'
        ? 'Queued · the computer is starting'
        : item.state === 'next'
          ? 'Read when this turn ends'
          : item.behind
            ? null
            : 'Read at the next step'
  return (
    <div
      className="border-border/80 max-w-180 rounded-lg border border-dashed px-3.5 py-2.5"
      data-waiting={item.state}
    >
      {(item.author || item.via) && (
        <div className="text-muted-foreground text-meta">
          {[item.author, item.via].filter(Boolean).join(' · ')}
        </div>
      )}
      <div className="text-foreground/80 line-clamp-3">
        <Rich text={item.text} size="reading" />
      </div>
      <div className="text-faint text-meta mt-1.5 flex min-h-6 items-center gap-2">
        <Mk mark="working" small />
        <span className="min-w-0 flex-1 truncate">
          {status ?? (
            <>
              Waits for <Rich text={item.behind!.title} />
              {long && (
                <span className="tabular-nums">
                  {' '}
                  · {formatDuration(waited)}
                </span>
              )}
            </>
          )}
        </span>
        {action && (
          <Tip label="Stop the current step so the agent reads this now (⌘↵ or Ctrl+↵ when sending)">
            <Button
              size="xs"
              variant={long ? 'secondary' : 'ghost'}
              className="text-meta h-6 flex-none"
              onClick={onSendNow}
            >
              Send now
            </Button>
          </Tip>
        )}
      </div>
    </div>
  )
}
