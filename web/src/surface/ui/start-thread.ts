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
