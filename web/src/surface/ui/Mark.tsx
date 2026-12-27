import { useLayoutEffect, useRef } from 'react'
import { cn } from '@/lib/utils'
import type { Mark } from '../store/views'

// The marks of design 026 4.5: a filled dot when it needs the person (amber; red
// when what needs them is a failure), a ring when it finished and waits to be
// looked at, a breathing dot while it works. Working is quiet on purpose: a dot
// that fades slowly.
const MARK: Record<string, string> = {
  needs: 'bg-status-pending',
  failed: 'bg-status-error',
  finished: 'shadow-[inset_0_0_0_2px_var(--muted-foreground)]',
  working:
    'bg-[var(--live,#1264A3)] animate-breathe motion-reduce:animate-none motion-reduce:opacity-70',
}
// The square behind: only its top and right edges, which clear the front square, so it needs no layering.
const STACK =
  "before:absolute before:inset-0 before:translate-x-[3px] before:-translate-y-[3px] before:rounded-xs before:border-t before:border-r before:border-muted-foreground/50 before:content-['']"
// The mark on its row's first line: beside the title it belongs to, not between
// the title and the line under it.
export function TitleMk({ mark, small, square, stack, className }: { mark: Mark; small?: boolean; square?: boolean; stack?: boolean; className?: string }) {
  return (
    <span className={cn('flex h-lh flex-none items-center self-start', className)}>
      <Mk mark={mark} small={small} square={square} stack={stack} />
    </span>
  )
}

export function Mk({
  mark,
  small,
  square,
  stack,
  className,
}: {
  mark: Mark
  small?: boolean
  // A thing's mark is a small square, a loose thread's a dot: the shape says which kind, the colour its state.
  square?: boolean
  // A thing with threads under it: a second square peeks out behind, up and to the right, so the mark says there is more inside.
  stack?: boolean
  className?: string
}) {
  const ref = useRef<HTMLSpanElement>(null)
  // Every working mark breathes in one phase, whenever it mounted: pin its
  // animation to the start of the document timeline.
  useLayoutEffect(() => {
    for (const a of ref.current?.getAnimations?.() ?? []) a.startTime = 0
  }, [mark])
  return (
    <span
      ref={ref}
      data-mark-dot={mark ?? ''}
      className={cn(
        'relative inline-block flex-none',
        square ? 'rounded-xs' : 'rounded-full',
        stack && STACK,
        small ? 'size-[0.4375rem]' : 'size-[0.5625rem]',
        mark && MARK[mark],
        className,
      )}
    />
  )
}
