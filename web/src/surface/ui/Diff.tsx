import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

// Text as it is written, in a box that scrolls, and the lines of a change in it.

export function Block({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <pre
      className={cn(
        'bg-foreground/4 max-h-60 overflow-auto rounded-lg px-3 py-2.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap [font-variant-ligatures:none]',
        className,
      )}
    >
      {children}
    </pre>
  )
}

/** Each line opens with its mark: `+`, `-`, or neither. */
export function Diff({ lines }: { lines: string[] }) {
  return (
    <Block className="px-0">
      {lines.map((l, i) => (
        <span
          key={i}
          className={cn(
            // A line that wraps goes on under its text, so the marks stand alone.
            'block pr-3 pl-[calc(0.75rem+2ch)] -indent-[2ch]',
            l.startsWith('+') &&
              'bg-status-running-bg/70 text-status-running dark:bg-status-running-bg/40',
            l.startsWith('-') &&
              'bg-status-error-bg/70 text-status-error dark:bg-status-error-bg/40',
          )}
        >
          {l || ' '}
        </span>
      ))}
    </Block>
  )
}
