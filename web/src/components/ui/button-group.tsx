import * as React from 'react'

import { cn } from '@/lib/utils'

// shadcn's button-group: buttons side by side as one shape, such as a result and its Merge.
// The corners where they meet are square and a line of the page parts them; alone, a button
// keeps its own shape.
function ButtonGroup({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="button-group"
      className={cn(
        '[&>*:not(:first-child)]:border-l-background inline-flex max-w-full [&>*:not(:first-child)]:rounded-l-none [&>*:not(:last-child)]:rounded-r-none',
        className,
      )}
      {...props}
    />
  )
}

export { ButtonGroup }
