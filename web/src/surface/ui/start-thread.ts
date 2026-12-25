import type { Surface } from '../store/surface-store'

// New thread is home with its box focused, also when home is already open (work 192).
export function startThread(surface: Surface) {
  surface.openStart()
  requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-draft="new"]')?.focus())
}
