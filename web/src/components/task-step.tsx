import type { ReactNode } from 'react'
import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'

/** One of the numbered steps of a task that is done in order, some of them elsewhere. */
export function TaskStep({
  n,
  done = false,
  title,
  children,
}: {
  n: number
  done?: boolean
  title: string
  children?: ReactNode
}) {
  return (
    <li className="flex gap-3">
      <span
        className={cn(
          'mt-px flex size-5 flex-none items-center justify-center rounded-full border text-xs font-medium tabular-nums',
          done && 'bg-foreground text-background border-transparent',
        )}
      >
        {done ? <Check className="size-3" aria-label="Done" /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <h3
          className={cn('text-sm font-medium', done && 'text-muted-foreground')}
        >
          {title}
        </h3>
        {children}
      </div>
    </li>
  )
}

/** What a step asks for, under its title. */
export function StepNote({ children }: { children: ReactNode }) {
  return (
    <p className="text-muted-foreground mt-0.5 text-xs text-pretty">
      {children}
    </p>
  )
}
