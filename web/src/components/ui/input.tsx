import * as React from 'react'

import { cn } from '@/lib/utils'

// `bare` is for a field inside something that already draws the box (a search bar, a
// title edited in place): it brings no border, fill or height, only what typing needs.
function Input({
  className,
  type,
  bare = false,
  ...props
}: React.ComponentProps<'input'> & { bare?: boolean }) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        bare
          ? 'placeholder:text-muted-foreground min-w-0 bg-transparent outline-none'
          : 'border-input file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring/60 disabled:bg-input/50 aria-invalid:border-destructive dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 h-8 w-full min-w-0 rounded-md border bg-transparent px-2.5 py-1 text-base transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-sm',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
