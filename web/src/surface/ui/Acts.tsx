import { Pressable } from '@/components/ui/pressable'
import type { ReactElement, ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { I } from './icons'
import { usePoint, type Target } from './use-point'

// Work 194: what can be done with a place in a thread, a passage or a whole message. Highlight keeps a
// passage marked; Copy link is its address; Look at this sends it Elsewhere with that address. Acting
// on a passage highlights it, whatever the act: the thread keeps where something was taken from.

// The name of an icon, for a pointer that rests on it; one on its way past sets off nothing.
export function Hint({ label, k, children, side = 'top' }: { label: ReactNode; k?: string; children: ReactElement; side?: 'top' | 'bottom' }) {
  return (
    <Tooltip delayDuration={250} disableHoverableContent>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} sideOffset={8}>
        {label}
        {k && <span className="opacity-55">{k}</span>}
      </TooltipContent>
    </Tooltip>
  )
}

// On a message, ink alone.
const INK =
  'text-muted-foreground hover:text-foreground focus-visible:focus-ring hover:bg-foreground/6 active:bg-foreground/10 grid h-6 w-7 flex-none cursor-pointer place-items-center rounded-md outline-none transition-colors duration-100 [&_svg]:size-3.5'

// A part of the bar, filling its height and meeting its neighbours; the bar's own edge clips it.
const PART =
  'text-muted-foreground hover:text-foreground hover:bg-foreground/6 active:bg-foreground/10 focus-visible:bg-foreground/8 focus-visible:text-foreground grid h-8 flex-none cursor-pointer place-items-center outline-none transition-colors duration-100 [@media(pointer:coarse)]:h-10'

// The acts on a whole message: icons, shown beside it under a passing pointer.
export function MessageActs({ sid, target }: { sid: string; target: () => Target | null }) {
  const surface = useSurface()
  const point = usePoint(sid)
  const run = (fn: (t: Target) => void) => () => {
    const t = target()
    if (t) fn(t)
  }
  return (
    <>
      {surface.canLink && (
        <Hint label="Copy link to message">
          <Pressable type="button" data-act="copy" aria-label="Copy link to this message" className={INK} onClick={run(point.copy)}>
            {I.link}
          </Pressable>
        </Hint>
      )}
      <Hint label="Look at this">
        <Pressable type="button" data-act="look" aria-label="Look at this message" className={INK} onClick={run(point.look)}>
          {I.look}
        </Pressable>
      </Hint>
    </>
  )
}

// The acts on a passage, as one bar. Highlight is its colour, the link an icon, and the one that acts
// at once says its name: no two of them are told apart by a guess.
export function PassageActs({
  lit,
  onMark,
  onCopy,
  onLook,
  keys,
  side,
}: {
  // Already highlighted: the first one takes that away.
  lit: boolean
  onMark: () => void
  onCopy: () => void
  onLook: () => void
  // The letters work only on a selection.
  keys?: boolean
  side: 'top' | 'bottom'
}) {
  const surface = useSurface()
  const icon = cn(PART, 'w-[34px] [@media(pointer:coarse)]:w-11')
  const name = lit ? 'Remove highlight' : 'Highlight'
  return (
    <>
      <Hint label={name} k={keys ? 'H' : undefined} side={side}>
        <Pressable type="button" data-act={lit ? 'unmark' : 'mark'} aria-label={name} aria-pressed={lit} className={cn(icon, 'group/dot')} onClick={onMark}>
          <span className={cn('relative grid place-items-center rounded-full p-[2px]', lit && 'ring-foreground/45 ring-1 group-hover/dot:ring-transparent')}>
            {I.swatch}
            {lit && (
              <svg viewBox="0 0 12 12" className="absolute size-3! text-black/70 opacity-0 group-hover/dot:opacity-100 group-focus-visible/dot:opacity-100 [@media(hover:none)]:opacity-100" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" aria-hidden>
                <path d="m4 4 4 4M8 4 4 8" />
              </svg>
            )}
          </span>
        </Pressable>
      </Hint>
      {surface.canLink && (
        <Hint label="Copy link" k={keys ? 'C' : undefined} side={side}>
          <Pressable type="button" data-act="copy" aria-label="Copy link to this passage" className={icon} onClick={onCopy}>
            {I.link}
          </Pressable>
        </Hint>
      )}
      <span className="bg-foreground/10 w-px flex-none" />
      <Pressable
        type="button"
        data-act="look"
        className={cn(PART, 'text-foreground flex items-center gap-1.5 px-3 text-[13px] font-medium whitespace-nowrap')}
        onClick={onLook}
      >
        Look at this
        {keys && <span className="text-muted-foreground/70 translate-y-[0.5px] text-[11px] leading-none font-normal [@media(pointer:coarse)]:hidden">L</span>}
      </Pressable>
    </>
  )
}
