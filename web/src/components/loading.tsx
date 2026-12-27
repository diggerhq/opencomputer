import type { ReactNode } from 'react'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

/**
 * Where content is on its way: a spinner and, when it helps, what is being
 * loaded. `center` puts it in the middle of the room it is given (a page, a
 * pane). For rows or a card whose shape is known, use Skeleton.
 */
export function Loading({
  children,
  center = false,
  className,
}: {
  children?: ReactNode
  center?: boolean
  className?: string
}) {
  return (
    <div
      role="status"
      className={cn(
        'text-muted-foreground flex items-center gap-2 text-sm',
        center && 'justify-center',
        className,
      )}
    >
      <Spinner size={children ? 16 : 20} />
      {children ?? <span className="sr-only">Loading</span>}
    </div>
  )
}
