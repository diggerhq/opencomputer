import * as React from 'react'
import { cn } from '@/lib/utils'

// `bare`: as Input's, for a box drawn by what holds it.
function Textarea({
  className,
  bare = false,
  ...props
}: React.ComponentProps<'textarea'> & { bare?: boolean }) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        bare
          ? 'placeholder:text-muted-foreground min-w-0 resize-none bg-transparent outline-none'
          : 'border-input placeholder:text-muted-foreground focus-visible:border-ring/60 disabled:bg-input/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 flex field-sizing-content min-h-16 w-full rounded-md border bg-transparent px-2.5 py-2 text-base transition-colors outline-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:ring-3 md:text-sm',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
