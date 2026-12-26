import type { ComponentProps } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useIsPhone } from '../phone/context'
import { ACT, LEAD as PHONE_LEAD, once, REST as PHONE_REST } from './press'

// A choice in the frame of the text box. It sits against the person's own words, so it is quieter than
// a page's button: no shadow, and the recommended one is a tint of the ink, not a slab of it. Round as
// Send is; the radius is half of one line's height, so a sentence that wraps is a soft block, not a pill.
const BASE =
  'h-auto min-h-7.5 max-w-full gap-2 rounded-[15px] px-3.5 py-1 text-left text-meta whitespace-normal shadow-none pointer-coarse:min-h-11 pointer-coarse:rounded-[22px] pointer-coarse:px-4'
const LEAD =
  'bg-foreground/10 text-strong font-medium hover:bg-foreground/15 hover:text-strong active:bg-foreground/20'
const REST =
  'border-foreground/12 text-muted-foreground font-normal hover:border-foreground/20 hover:bg-hover hover:text-foreground active:bg-pressed'

/** `lead`: the one the person most likely wants, at most one in a row. */
export function Choice({ lead = false, className, onClick, ...props }: { lead?: boolean } & Omit<ComponentProps<typeof Button>, 'variant' | 'size'>) {
  const phone = useIsPhone()
  // On a phone, in the app's own size there: drawn small, pressed large, and with no edge.
  const look = phone ? cn(ACT, lead ? PHONE_LEAD : PHONE_REST) : cn(BASE, lead ? LEAD : REST)
  return <Button variant="ghost" className={cn(look, className)} onClick={phone ? (e) => once(() => onClick?.(e)) : onClick} {...props} />
}
