import { useLayoutEffect, useRef } from 'react'
import { cn } from '@/lib/utils'
import type { Mark } from '../store/area-views'
import { I } from './icons'

// The mark of a piece of work (design 025 section 5.2). Each has a shape of
// its own and a text label, so none is told apart by colour alone: a tick
// (finished), a filled amber dot (needs you), a breathing blue dot (working),
// a faint ring (asleep). Quiet and resting work has none.

const LABEL: Record<NonNullable<Mark>, string> = {
  finished: 'finished',
  yours: 'needs you',
  working: 'working',
  asleep: 'asleep',
}

const DOT: Record<string, string> = {
  yours: 'bg-status-pending',
  working: 'bg-[var(--live,#1264A3)] animate-breathe motion-reduce:animate-none motion-reduce:opacity-70',
  asleep: 'shadow-[inset_0_0_0_1.5px_var(--faint)] opacity-60',
}

export function WorkMark({ mark, small, className }: { mark: Mark; small?: boolean; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  // Every working mark breathes in one phase, as today's marks do (Mark.tsx).
  useLayoutEffect(() => {
    for (const a of ref.current?.getAnimations?.() ?? []) a.startTime = 0
  }, [mark])
  return (
    <span className={cn('inline-flex size-3.5 flex-none items-center justify-center', className)} data-work-mark={mark ?? ''}>
      {mark === 'finished' ? (
        <span className="text-muted-foreground inline-flex">{I.check}</span>
      ) : (
        <span ref={ref} className={cn('inline-block rounded-full', small ? 'size-[7px]' : 'size-[9px]', mark && DOT[mark])} />
      )}
      {mark && <span className="sr-only">{LABEL[mark]}</span>}
    </span>
  )
}

// The sidebar's signals for an area: a count of asks (amber), a live mark
// while anything is working, and a softer mark for "changed since you looked".
export function Signal({ kind, label }: { kind: 'needs' | 'live' | 'changed'; label: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    for (const a of ref.current?.getAnimations?.() ?? []) a.startTime = 0
  }, [kind])
  return (
    <span className="inline-flex size-3 flex-none items-center justify-center">
      <span
        ref={ref}
        className={cn(
          'inline-block rounded-full',
          kind === 'needs' && 'bg-status-pending size-[7px]',
          kind === 'live' && 'size-[7px] animate-breathe bg-[var(--live,#1264A3)] motion-reduce:animate-none motion-reduce:opacity-70',
          kind === 'changed' && 'size-[5px] bg-[var(--live,#1264A3)] opacity-55',
        )}
      />
      <span className="sr-only">{label}</span>
    </span>
  )
}
