import { useRef, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { PRESS } from './press'
import { useFootSize } from './viewport'

// What the phone's screens are made of (work 195): one raised material, `bg-lift`, for what asks for
// the person and for the box, and one fill, `bg-fill`, for what is pressed on it. No frames, no rules
// between things: space and fill do that.

// The foot of every screen, where the thumb is. It has no edge: what is above fades out under it.
export function Foot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useFootSize(ref)
  return (
    <div
      ref={ref}
      data-foot=""
      className="before:from-background relative z-10 flex flex-none flex-col px-2 pt-1 pb-[max(0.75rem,calc(env(safe-area-inset-bottom)-0.375rem))] before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-7 before:bg-linear-to-t before:to-transparent in-data-[keyboard]:pb-2"
    >
      {children}
    </div>
  )
}

export type Choice = {
  label: string
  // What choosing it leads to, where there is room to say.
  then?: string | null
  // The one to press: the agent's recommendation, or the step itself.
  pick?: boolean
  // Not an answer but the way to one: write it, see them all.
  way?: 'write' | 'all'
  run: () => void
}

const ACT = cn(PRESS, 'text-reading bg-fill active:bg-fill-press min-h-12 rounded-[14px] px-4 py-2.5 leading-snug')
// As many letters as half a card holds.
const HALF = 17

// What a question can be answered with. Two short ones stand side by side, the one to press filled;
// more, or longer, are rows across the card, read one under the other.
export function Choices({ of, className }: { of: Choice[]; className?: string }) {
  if (!of.length) return null
  if (of.length === 2 && of.every((c) => c.label.length <= HALF && !c.then && !c.way))
    return (
      <div className={cn('grid grid-cols-2 gap-2', className)}>
        {/* The one to press is under the thumb, at the right. */}
        {[...of].sort((a, b) => Number(!!a.pick) - Number(!!b.pick)).map((c, i) => (
          <button key={i} type="button" className={cn(ACT, 'text-center font-medium', c.pick && 'bg-primary text-primary-foreground active:bg-primary/85')} onClick={c.run}>
            {c.label}
          </button>
        ))}
      </div>
    )
  return (
    <div className={cn('grid gap-1.5', className)}>
      {of.map((c, i) => (
        <button
          key={i}
          type="button"
          className={cn(
            ACT,
            'flex items-center gap-3 text-left',
            c.way === 'write' && 'text-muted-foreground rounded-full',
            c.way === 'all' && 'text-muted-foreground bg-transparent',
          )}
          onClick={c.run}
        >
          <span className="min-w-0 flex-1">
            <span className={cn('block text-pretty', !c.way && 'font-medium')}>{c.label}</span>
            {c.then && <span className="text-muted-foreground text-meta mt-0.5 block">{c.then}</span>}
          </span>
          {c.pick && of.length > 1 && <span className="text-muted-foreground text-xs">Recommended</span>}
          {c.way === 'all' && <ChevronRight className="size-4 flex-none" />}
        </button>
      ))}
    </div>
  )
}

// Replies the agent offers: said in a tap, so they look like something to say.
export function Chips({ of, className }: { of: Choice[]; className?: string }) {
  return (
    <div className={cn('flex flex-wrap gap-1.5', className)}>
      {of.map((c, i) => (
        <button key={i} type="button" className={cn(PRESS, 'bg-fill active:bg-fill-press text-reading relative min-h-10 rounded-[20px] px-4 py-2 text-left leading-snug after:absolute after:-inset-y-0.5 after:inset-x-0')} onClick={c.run}>
          {c.label}
        </button>
      ))}
    </div>
  )
}
