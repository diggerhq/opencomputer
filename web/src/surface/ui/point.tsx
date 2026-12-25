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
  return {
    // A highlight made by hand: it stays in the thread until removed.
    mark: (t: Target) => {
      if (t.at !== null && !t.whole) addMark(sid, t.at, passageKey(t.text))
    },
    copy: (t: Target) => surface.copyLink(place(t)),
    look: (t: Target) =>
      surface.elsewhere(sid, `Look at this, from ${origin(t)}:\n\n${quoted(t.text)}`, { passage: t.text }),
    quote: (t: Target) => {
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

// A label at once: these are icons alone, so the name must not wait.
export function Hint({ label, k, children, side = 'top' }: { label: ReactNode; k?: string; children: ReactElement; side?: 'top' | 'bottom' }) {
  return (
    <Tooltip delayDuration={0} disableHoverableContent>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} sideOffset={4}>
        {label}
        {k && <span className="opacity-55">{k}</span>}
      </TooltipContent>
    </Tooltip>
  )
}

export const ACT =
  'text-muted-foreground hover:text-foreground hover:bg-foreground/8 active:bg-foreground/12 focus-visible:focus-ring grid flex-none cursor-pointer place-items-center rounded-[5px] outline-none transition-colors'

// The three marks. `target` is read when one is pressed; `after` puts away whatever showed them.
export function Trio({
  sid,
  target,
  after,
  small,
  keys,
  what,
  side,
  mark,
}: {
  sid: string
  target: () => Target | null
  after?: () => void
  small?: boolean
  // The letters are live only on a selection.
  keys?: boolean
  what: 'passage' | 'message'
  side?: 'top' | 'bottom'
  // Only a passage is highlighted by hand.
  mark?: boolean
}) {
  const surface = useSurface()
  const point = usePoint(sid)
  const run = (fn: (t: Target) => void) => () => {
    const t = target()
    if (t) fn(t)
    after?.()
  }
  const size = cn(ACT, small ? 'size-6 [&_svg]:size-3.5' : 'size-7')
  return (
    <>
      {mark && (
        <Hint label="Highlight" k={keys ? 'H' : undefined} side={side}>
          <button type="button" data-act="mark" aria-label="Highlight" className={size} onClick={run(point.mark)}>
            {I.highlighter}
          </button>
        </Hint>
      )}
      {surface.canLink && (
        <Hint label={`Copy link to this ${what}`} k={keys ? 'C' : undefined} side={side}>
          <button type="button" data-act="copy" aria-label={`Copy link to this ${what}`} className={size} onClick={run(point.copy)}>
            {I.link}
          </button>
        </Hint>
      )}
      <Hint label="Quote in the box" k={keys ? 'Q' : undefined} side={side}>
        <button type="button" data-act="quote" aria-label="Quote in the box" className={size} onClick={run(point.quote)}>
          {I.quote}
        </button>
      </Hint>
      <Hint label="Look at this, elsewhere" k={keys ? 'L' : undefined} side={side}>
        <button type="button" data-act="look" aria-label="Look at this, elsewhere" className={size} onClick={run(point.look)}>
          {I.forward}
        </button>
      </Hint>
    </>
  )
}

// The surface the marks sit on wherever they float: paper, a hairline, hardly a shadow.
export const FLOAT = 'bg-popover text-popover-foreground border-foreground/12 flex items-center gap-px rounded-[7px] border p-0.5 shadow-[0_1px_3px_rgb(0_0_0/0.08)]'
