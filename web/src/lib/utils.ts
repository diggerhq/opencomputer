import { clsx, type ClassValue } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

// The type sizes index.css adds to Tailwind's scale, so `text-reading` is
// merged as a size (it replaces `text-sm`), not taken for a color; and the
// button's radii, so a screen's `rounded-none` replaces them.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['meta', 'reading', 'mono', '2xs', '3xs'],
      radius: ['button', 'button-sm'],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
