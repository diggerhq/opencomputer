import type { ComponentProps } from 'react'
import { Loader2Icon, type LucideIcon } from 'lucide-react'

import { cn } from '@/lib/utils'

// shadcn's spinner. Inside a button it takes the size the button gives its icons; elsewhere it is
// 16px, or `size`. It says nothing to a screen reader: the words beside it do, or Loading
// (components/loading.tsx), which is for a place whose content is on its way.
// `icon` with `active` is for an icon that turns while it works, as Refresh does.
function Spinner({
  icon: Icon = Loader2Icon,
  active = true,
  size = 16,
  className,
  ...props
}: Omit<ComponentProps<LucideIcon>, 'ref'> & {
  icon?: LucideIcon
  active?: boolean
}) {
  return (
    <Icon
      data-slot="spinner"
      size={size}
      className={cn(
        'shrink-0',
        active && 'animate-spin motion-reduce:animate-none',
        className,
      )}
      aria-hidden
      {...props}
    />
  )
}

export { Spinner }
