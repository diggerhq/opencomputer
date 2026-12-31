import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useThread } from '../hooks'
import { clockOf, useCall, useNow } from '../voice/call-store'
import { CallHost, CallView } from '../voice/CallPanel'

// A voice call on a phone (design 035): it has the screen, as a phone call does. Put down, it is a pill at the
// top of whatever is open, and a tap brings it back; the thread goes on underneath either way.
export function PhoneCall() {
  const c = useCall()
  return (
    <>
      <CallHost />
      {c && <Screen key={c.sid} />}
    </>
  )
}

function Screen() {
  const c = useCall()
  const thread = useThread(c?.sid ?? null)
  const now = useNow(c?.phase === 'live')
  const [down, setDown] = useState(false)
  if (!c) return null
  const title = thread?.title ?? 'Call'
  if (down)
    return (
      <div className="shadow-float z-overlay fixed top-[calc(env(safe-area-inset-top)+3.5rem)] left-1/2 max-w-[70vw] -translate-x-1/2 rounded-full">
      <Button
        variant="outline"
        shape="pill"
        className="max-w-full"
        data-call-pill
        aria-label={`Back to the call with ${title}`}
        onClick={() => setDown(false)}
      >
        <span
          className={cn('bg-primary size-3 flex-none rounded-full transition-transform', c.phase !== 'live' && 'opacity-40')}
          style={{ transform: `scale(${1 + (c.speaking ? 0.25 : Math.min(c.level * 3, 0.4))})` }}
        />
        <span className="min-w-0 truncate">{title}</span>
        <span className="text-muted-foreground tabular-nums">{c.phase === 'live' ? clockOf(c.started, now) : '…'}</span>
      </Button>
      </div>
    )
  return (
    <div
      className="bg-background animate-in fade-in-0 slide-in-from-bottom-4 fixed inset-0 z-overlay flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] duration-200"
      data-phone-call
    >
      <header className="flex h-12 flex-none items-center gap-1 px-1">
        <Button variant="ghost" size="icon-touch" aria-label="Back to the thread" onClick={() => setDown(true)}>
          <ChevronDown />
        </Button>
        <span className="min-w-0 truncate font-medium">{title}</span>
      </header>
      <CallView />
    </div>
  )
}
