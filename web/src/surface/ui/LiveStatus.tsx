import { useEffect, useState } from 'react'
import { useConversation, useS } from '../hooks'
import { Mk } from './Mark'
import { liveOf } from './live-line'

function clock(seconds: number): string {
  const s = Math.max(0, seconds)
  if (s < 3600)
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  const h = Math.floor(s / 3600)
  if (h < 48)
    return `${h}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
  return `${Math.floor(h / 24)}d`
}

export function LiveStatus({ sid }: { sid: string }) {
  const convo = useConversation(sid)
  const session = useS((s) => (sid ? s.rows.session.get(sid) : undefined))
  const live = liveOf(
    convo.items,
    convo.working,
    session?.status,
    session?.createdAt,
  )
  // The work row's start. A new step does not change it, so the clock holds.
  const since = live?.since ?? null
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!since) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [since])
  if (!live) return null
  const elapsed = since ? Math.floor((now - Date.parse(since)) / 1000) : 0
  return (
    <div
      role="status"
      aria-live="polite"
      data-live-status=""
      className="mx-[max(1rem,calc(50%-22.5rem))] flex h-11 min-w-0 items-center gap-2 px-1"
    >
      <Mk mark="working" small />
      <span
        key={live.label}
        className="oc-live-text text-muted-foreground text-meta min-w-0 flex-1 truncate"
      >
        {live.label}
      </span>
      {since && (
        <span className="text-faint text-meta shrink-0 tabular-nums">
          {clock(elapsed)}
        </span>
      )}
    </div>
  )
}
