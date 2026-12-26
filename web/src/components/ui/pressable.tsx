import * as React from 'react'

import { cn } from '@/lib/utils'

// Anything pressed that is not a Button in look: a row, a chip, a fold's head, words in a line.
// It brings what every such thing needs (it never submits a form, and the keyboard's focus shows)
// and no look of its own; the look is the caller's classes. For an act with a button's look, Button.
function Pressable({
  className,
  type = 'button',
  ...props
}: React.ComponentProps<'button'>) {
  return (
    <button
      data-slot="pressable"
      type={type}
      className={cn('focus-visible:focus-ring outline-none', className)}
      {...props}
    />
  )
}

export { Pressable }
