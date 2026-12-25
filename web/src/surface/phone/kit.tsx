import { useRef, type ReactNode } from 'react'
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
  run: () => void
}

// Short ones stand side by side; any longer, one under the other.
const beside = (of: Choice[]) =>
  of.length <= 3 && of.every((c) => !c.then) && Math.max(...of.map((c) => c.label.length)) <= [40, 16, 10][of.length - 1]

// What a question can be answered with, as one control cut into its answers, each a thumb high. A
// label can be a sentence: it wraps.
export function Choices({ of }: { of: Choice[] }) {
  if (!of.length) return null
  const row = beside(of)
  return (
    <div className={cn('grid gap-px overflow-hidden rounded-xl', row && 'auto-cols-fr grid-flow-col')}>
      {of.map((c, i) => (
        <button
          key={i}
          type="button"
          onClick={c.run}
          className={cn(
            'text-reading bg-foreground/[6%] active:bg-foreground/[16%] focus-visible:focus-ring flex min-h-11 min-w-0 flex-col justify-center px-3.5 py-2.5 leading-snug transition-colors duration-100 outline-none select-none focus-visible:-outline-offset-2',
            row && of.length > 1 ? 'items-center text-center' : 'items-start text-left',
            c.pick && 'bg-foreground/[13%] text-strong font-medium',
            c.quiet && 'text-muted-foreground',
          )}
        >
          {c.label}
          {c.then && <span className="text-muted-foreground text-meta mt-0.5 font-normal">{c.then}</span>}
        </button>
      ))}
    </div>
  )
}
