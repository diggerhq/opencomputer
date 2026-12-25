import { useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useFootSize } from './viewport'

// The panel at the foot of every screen, where the thumb is: the box, always, and what belongs to it.
export function Foot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useFootSize(ref)
  return (
    <div
      ref={ref}
      data-foot=""
      className="bg-sidebar relative z-10 flex flex-none flex-col border-t px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] in-data-[keyboard]:pb-2"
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
  quiet?: boolean
  icon?: ReactNode
  run: () => void
}

// What a question can be answered with: the app's buttons at a thumb's size, the one to press filled.
// Few and short, they stand in a row, each as wide as its words. Longer, they are read one under the
// other, all as wide as the widest; with what each leads to under it, across the whole width.
const ACT =
  'text-reading relative h-auto min-h-10 max-w-full rounded-lg px-3.5 py-2 text-left leading-snug whitespace-normal after:absolute after:-inset-0.5'
// What a row holds at the narrowest phone, in letters: a button is its words and about four more.
const ROW_LETTERS = 38

export function Choices({ of, className }: { of: Choice[]; className?: string }) {
  if (!of.length) return null
  const wide = of.some((c) => c.then)
  const stack = wide || of.reduce((n, c) => n + c.label.length + 4, 0) > ROW_LETTERS
  return (
    <div className={cn(wide ? 'grid gap-2' : stack ? 'grid w-fit max-w-full gap-2' : 'flex flex-wrap items-center gap-2', className)}>
      {of.map((c, i) => (
        <Button
          key={i}
          variant={c.pick ? 'default' : c.quiet ? 'ghost' : 'outline'}
          className={cn(ACT, stack && 'justify-start', wide && 'flex-col items-start justify-center', c.quiet && 'text-muted-foreground')}
          onClick={c.run}
        >
          {c.icon}
          {c.label}
          {c.then && <span className="text-meta font-normal opacity-65">{c.then}</span>}
        </Button>
      ))}
    </div>
  )
}
