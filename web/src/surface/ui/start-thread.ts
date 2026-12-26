import type { Surface } from '../store/surface-store'

// New thread is home with its box focused, also when home is already open (work 192).
// `now` draws home within the call, for a phone (phone/nav.ts).
export function startThread(surface: Surface, now?: (change: () => void) => void) {
  const focus = () => document.querySelector<HTMLElement>('[data-draft="new"]')?.focus()
  if (now) {
    now(() => surface.openStart())
    return focus()
  }
  surface.openStart()
  requestAnimationFrame(focus)
}

/** Home with `text` in the box of a new thread, to edit and send. What is written there and not sent stays, with
 *  the text after it, unless it is one of `ours`, put there by an earlier press. */
export function startWith(surface: Surface, text: string, ours: readonly string[], now?: (change: () => void) => void) {
  const was = surface.get().drafts.new ?? ''
  surface.setScope(null)
  surface.setDraft('new', !was.trim() || ours.includes(was) ? text : `${was.trimEnd()}\n\n${text}`)
  startThread(surface, now)
}
