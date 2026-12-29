import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

// What the sections of a published bot's column are made of.

/** One line of these sections: what it is, and a line under it. */
export function BotLine({
  icon,
  title,
  end,
  asked = false,
  children,
}: {
  icon: ReactNode
  title: string
  /** What can be done with it. */
  end?: ReactNode
  /** It waits for the reader. */
  asked?: boolean
  children?: ReactNode
}) {
  return (
    <div
      className={cn(
        'group/line phone:min-h-11 flex min-h-8 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-sm',
        asked && 'bg-status-pending-bg dark:bg-status-pending/25',
      )}
    >
      <span className="text-muted-foreground flex-none">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate" title={title}>
          {title}
        </span>
        {children ? (
          <span className="text-muted-foreground block text-xs text-pretty">
            {children}
          </span>
        ) : null}
      </span>
      {end}
    </div>
  )
}

/** A line of text in a section, where it has no entry to show. */
export function Note({
  alert = false,
  children,
}: {
  alert?: boolean
  children: ReactNode
}) {
  return (
    <p
      role={alert ? 'alert' : undefined}
      className={cn(
        'px-2 py-1 text-xs text-pretty',
        alert ? 'text-destructive' : 'text-muted-foreground',
      )}
    >
      {children}
    </p>
  )
}
