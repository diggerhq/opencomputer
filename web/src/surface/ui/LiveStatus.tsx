import { useEffect, useState } from 'react'
import { useConversation } from '../hooks'
import type { Item, Step } from '../store/transcript'
import { Mk } from './Mark'

// One line above the composer while a turn runs. The words change in place.
// The clock is the turn's, so a new step does not start it over. Between
// tools the line says Thinking, and it leaves when the turn ends.

const ING: Record<string, string> = {
  read: 'Reading',
  run: 'Running',
  edit: 'Editing',
  search: 'Searching',
  write: 'Writing',
  open: 'Opening',
  check: 'Checking',
  look: 'Looking',
}

function present(title: string): string {
  const plain = title.replace(/`/g, '').trim()
  const m = /^([A-Za-z]+)\b([\s\S]*)$/.exec(plain)
  if (!m) return plain
  const ing = ING[m[1].toLowerCase()]
  return ing ? `${ing}${m[2]}` : plain
}

function liveOf(
  items: Item[],
  working: boolean,
): { label: string; since: string | null } | null {
  if (!working) return null
  const work = [...items]
    .reverse()
    .find(
      (i): i is Extract<Item, { kind: 'work' }> =>
        i.kind === 'work' && !i.settled,
    )
  const step = work
    ? [...work.entries]
        .reverse()
        .find((e): e is Step => e.kind === 'step' && e.status === 'running')
    : undefined
  return {
    label: step ? present(step.title) : 'Thinking',
    since: work?.since ?? null,
  }
}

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
  const live = liveOf(convo.items, convo.working)
  // When the turn began. A new step does not change it, so the clock holds.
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
      className="mx-[max(1rem,calc(50%-22.5rem))] flex h-11 in-data-[foot]:mx-2 in-data-[foot]:-mt-2 in-data-[foot]:h-10 min-w-0 items-center gap-2 px-1"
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
