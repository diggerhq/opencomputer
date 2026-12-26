import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

// The browser's own select, for a short list in a form: it opens the platform's picker,
// which is the right one on a phone. For a menu with hints or separators, Select in
// components/form.tsx.
const nativeSelectVariants = cva(
  'min-w-0 outline-none focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'border-input bg-background rounded-md border text-sm',
        // Inside something that already draws the box: a field with a label in it, a toolbar.
        bare: 'bg-transparent text-sm',
      },
      size: {
        default: 'h-9 px-3',
        sm: 'h-8 px-2.5',
        xs: 'h-8 px-2 text-xs',
        none: '',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)

function NativeSelect({
  className,
  variant,
  size,
  ...props
}: Omit<React.ComponentProps<'select'>, 'size'> &
  VariantProps<typeof nativeSelectVariants>) {
  return (
    <select
      data-slot="native-select"
      className={cn(nativeSelectVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { NativeSelect }
