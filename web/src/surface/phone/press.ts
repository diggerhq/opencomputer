import { cn } from '@/lib/utils'

// How a control answers a finger.
export const PRESS =
  'outline-none select-none focus-visible:focus-ring transition-[background-color,color,scale,opacity] duration-150 ease-snappy active:scale-[0.97]'

// A round control on the page itself, as the box is.
export const ROUND = cn(PRESS, 'bg-lift shadow-lift text-foreground flex size-11 flex-none items-center justify-center rounded-full active:bg-fill-press [&_svg]:size-5')
