import * as React from 'react'

import { cn } from '@/lib/utils'

// One of several, of which one is chosen: the browser's own radio, so a group of them
// with one name moves by the arrow keys as people expect.
function Radio({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type="radio"
      data-slot="radio"
      className={cn(
        'shrink-0 cursor-pointer disabled:cursor-default',
        className,
      )}
      {...props}
    />
  )
}

export { Radio }
