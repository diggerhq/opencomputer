import * as React from 'react'
import { ChevronDownIcon } from 'lucide-react'

import { cn } from '@/lib/utils'

// shadcn's native-select: the browser's own select, so a phone opens its own picker, drawn
// like Input with our chevron. `className` goes on the wrapper, which sets the width. For
// a menu with hints or separators, Select in components/form.tsx.
// `bare` is for a select inside something that already draws the box (the organization
// picker in the header): no border, fill or height.
type NativeSelectProps = Omit<React.ComponentProps<'select'>, 'size'> & {
  size?: 'sm' | 'default'
  bare?: boolean
}

function NativeSelect({
  className,
  size = 'default',
  bare = false,
  ...props
}: NativeSelectProps) {
  return (
    <div
      className={cn(
        'group/native-select relative w-fit has-[select:disabled]:opacity-50',
        className,
      )}
      data-slot="native-select-wrapper"
      data-size={size}
    >
      <select
        data-slot="native-select"
        data-size={size}
        className={cn(
          'w-full min-w-0 appearance-none bg-transparent outline-none select-none disabled:pointer-events-none disabled:cursor-not-allowed',
          bare
            ? 'focus-visible:focus-ring pr-5'
            : 'border-input focus-visible:border-ring/60 aria-invalid:border-destructive dark:bg-input/30 dark:aria-invalid:border-destructive/50 h-8 rounded-md border py-1 pr-8 pl-2.5 text-sm transition-colors data-[size=sm]:h-7 data-[size=sm]:py-0.5 data-[size=sm]:text-xs',
        )}
        {...props}
      />
      <ChevronDownIcon
        className={cn(
          'text-muted-foreground pointer-events-none absolute top-1/2 -translate-y-1/2 select-none',
          bare ? 'right-0 size-3.5' : 'right-2.5 size-4',
        )}
        aria-hidden="true"
        data-slot="native-select-icon"
      />
    </div>
  )
}

function NativeSelectOption({
  className,
  ...props
}: React.ComponentProps<'option'>) {
  return (
    <option
      data-slot="native-select-option"
      className={cn('bg-[Canvas] text-[CanvasText]', className)}
      {...props}
    />
  )
}

function NativeSelectOptGroup({
  className,
  ...props
}: React.ComponentProps<'optgroup'>) {
  return (
    <optgroup
      data-slot="native-select-optgroup"
      className={cn('bg-[Canvas] text-[CanvasText]', className)}
      {...props}
    />
  )
}

export { NativeSelect, NativeSelectOptGroup, NativeSelectOption }
