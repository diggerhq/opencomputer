import type { ReactElement, ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { I } from './icons'
import { addMark, passageKey } from './links'

// PROTOTYPE (work 194): one gesture at every level. Point at a passage, a message or a thread, and
// the same three marks do the same three things with it: its address, a quote of it in the box, or
// sending it to be looked at elsewhere. Each carries the address, so each use links two threads.

// What is pointed at in a thread: the message (`at`, its event), and its words; `whole` when it is
// the message itself and not a passage of it.
export type Target = { at: number | null; text: string; whole: boolean }

function quoted(text: string): string {
  return text
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n')
}

// A whole message quoted is its opening: the link under it leads to the rest.
function opening(text: string): string {
  const lines = text.split('\n').filter((l) => l.trim())
  let out = lines.slice(0, 3).join('\n')
  if (out.length > 280) out = out.slice(0, 279).trimEnd()
  return out.length < text.trim().length ? `${out} …` : out
}

export function usePoint(sid: string) {
  const surface = useSurface()
  const place = (t: Target) => ({ thread: sid, at: t.at, q: t.whole || t.at === null ? null : passageKey(t.text) })
  // Where it came from, as a link: the name is redrawn from the address wherever it is read.
  const origin = (t: Target) => {
    const url = surface.linkOf(place(t))
    const name = surface.store.getState().rows.session.get(sid)?.title || 'this thread'
    return url ? `[${name}](${url})` : name
  }
  // Acting on a passage highlights it, whatever the act: it is where something was taken from.
  const mark = (t: Target) => {
    if (t.at !== null && !t.whole) addMark(sid, t.at, passageKey(t.text))
  }
  return {
    mark,
    copy: (t: Target) => {
      mark(t)
      surface.copyLink(place(t))
    },
    look: (t: Target) => {
      mark(t)
      surface.elsewhere(sid, `Look at this, from ${origin(t)}:\n\n${quoted(t.text)}`, { passage: t.text })
    },
    quote: (t: Target) => {
      mark(t)
      const key = `t:${sid}`
      const was = surface.store.getState().drafts[key] ?? ''
      surface.setDraft(key, `${quoted(t.whole ? opening(t.text) : t.text)}\n\nFrom ${origin(t)}\n\n${was}`)
      // After the box has drawn the quote: focus it with the caret at the end, under the quote.
      setTimeout(() => {
        const box = document.querySelector<HTMLElement>(`[data-draft="${key}"]`)
        if (!box) return
        box.focus()
        const r = document.createRange()
        r.selectNodeContents(box)
        r.collapse(false)
        getSelection()?.removeAllRanges()
        getSelection()?.addRange(r)
      }, 30)
    },
  }
}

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

export const ACT =
  'text-muted-foreground hover:text-foreground hover:bg-hover active:bg-pressed focus-visible:focus-ring grid flex-none cursor-pointer place-items-center rounded-md outline-none transition-colors duration-100'

// A part of the bar, filling its height and meeting its neighbours; the bar's own edge clips it.
const PART =
  'text-muted-foreground hover:text-foreground hover:bg-foreground/6 active:bg-foreground/10 focus-visible:bg-foreground/8 focus-visible:text-foreground grid h-8 flex-none cursor-pointer place-items-center outline-none transition-colors duration-100 [@media(pointer:coarse)]:h-10'

// What can be done with a place. `target` is read when one is pressed; `after` puts away whatever
// showed them. Highlight is its colour, the two that carry words are icons, and the one that acts
// at once says its name: no two of them are told apart by a guess.
export function Acts({
  sid,
  target,
  after,
  keys,
  what,
  side,
  mark,
  icons,
}: {
  sid: string
  target: () => Target | null
  after?: () => void
  // The letters are live only on a selection.
  keys?: boolean
  what: 'passage' | 'message'
  side?: 'top' | 'bottom'
  // Only a passage has a highlight, and any highlight can be taken away.
  mark?: { on: boolean; toggle: () => void }
  // On a message, where they show under a passing pointer: icons alone.
  icons?: boolean
}) {
  const surface = useSurface()
  const point = usePoint(sid)
  const run = (fn: (t: Target) => void) => () => {
    const t = target()
    if (t) fn(t)
    after?.()
  }
  // On a message, ink alone. In the bar each is a part of the bar: edge to edge, no box in a box.
  const size = icons ? cn(ACT, 'size-6 hover:bg-transparent active:bg-transparent [&_svg]:size-3.5') : cn(PART, 'w-[34px] [@media(pointer:coarse)]:w-10')
  const swatch = mark && (mark.on ? 'Remove highlight' : 'Highlight')
  return (
    <>
      {mark && (
        <Hint label={swatch} k={keys ? 'H' : undefined} side={side}>
          <button
            type="button"
            data-act={mark.on ? 'unmark' : 'mark'}
            aria-label={swatch}
            aria-pressed={mark.on}
            className={cn(size, 'group/dot')}
            onClick={() => {
              mark.toggle()
              after?.()
            }}
          >
            <span className={cn('relative grid place-items-center rounded-full p-[2px]', mark.on && 'ring-foreground/45 ring-1 group-hover/dot:ring-transparent')}>
              {I.swatch}
              {mark.on && (
                <svg viewBox="0 0 12 12" className="absolute size-3! text-black/70 opacity-0 group-hover/dot:opacity-100 group-focus-visible/dot:opacity-100" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" aria-hidden>
                  <path d="m4 4 4 4M8 4 4 8" />
                </svg>
              )}
            </span>
          </button>
        </Hint>
      )}
      <Hint label="Quote" k={keys ? 'Q' : undefined} side={side}>
        <button type="button" data-act="quote" aria-label="Quote" className={size} onClick={run(point.quote)}>
          {I.quote}
        </button>
      </Hint>
      {surface.canLink && (
        <Hint label={what === 'message' ? 'Copy link to message' : 'Copy link'} k={keys ? 'C' : undefined} side={side}>
          <button type="button" data-act="copy" aria-label={`Copy link to this ${what}`} className={size} onClick={run(point.copy)}>
            {I.link}
          </button>
        </Hint>
      )}
      {icons ? (
        <Hint label="Look at this" side={side}>
          <button type="button" data-act="look" aria-label="Look at this" className={size} onClick={run(point.look)}>
            {I.look}
          </button>
        </Hint>
      ) : (
        <>
          <span className="bg-foreground/10 w-px flex-none" />
          <button
            type="button"
            data-act="look"
            className={cn(PART, 'text-foreground flex items-center gap-1.5 px-3 text-[13px] font-medium whitespace-nowrap')}
            onClick={run(point.look)}
          >
            Look at this
            {keys && <span className="text-muted-foreground/70 text-[11px] leading-none font-normal translate-y-[0.5px] [@media(pointer:coarse)]:hidden">L</span>}
          </button>
        </>
      )}
    </>
  )
}

// The surface they float on: paper lifted off paper by its shadow and a hair of ink, no drawn box.
export const FLOAT =
  'bg-popover text-popover-foreground rounded-[9px] shadow-[0_0_0_0.5px_rgb(20_19_17/0.14),0_1px_2px_rgb(20_19_17/0.05),0_8px_24px_-6px_rgb(20_19_17/0.16)] dark:shadow-[0_0_0_0.5px_rgb(255_255_255/0.16),0_8px_24px_-6px_rgb(0_0_0/0.6)]'
