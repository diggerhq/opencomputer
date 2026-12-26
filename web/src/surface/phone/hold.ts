import { useEffect, useEffectEvent } from 'react'

// A press held on something on a phone (work 195): what a row of the list, or Send, has more of. A finger
// has no hover and no right-click, so this is where that is.

const HOLD_MS = 420
// Further is a scroll or a swipe.
const SLOP = 8

/** `target`: the selector of what can be held. */
export function useHold(target: string, onHeld: (el: HTMLElement) => void) {
  const held = useEffectEvent(onHeld)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let from: { x: number; y: number } | null = null
    // The finger that held it is still down: what it does until it lifts is nothing more.
    let fired = false
    const drop = () => {
      clearTimeout(timer)
      from = null
    }
    const start = (e: TouchEvent) => {
      drop()
      fired = false
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>(target) : null
      if (!el || e.touches.length > 1) return
      from = { x: e.touches[0].clientX, y: e.touches[0].clientY }
      timer = setTimeout(() => {
        fired = true
        held(el)
      }, HOLD_MS)
    }
    const eat = (e: TouchEvent) => {
      if (e.cancelable) e.preventDefault()
      e.stopPropagation()
    }
    const move = (e: TouchEvent) => {
      if (fired) return eat(e)
      const t = e.touches[0]
      if (from && Math.hypot(t.clientX - from.x, t.clientY - from.y) > SLOP) drop()
    }
    const end = (e: TouchEvent) => {
      drop()
      // No click: what was held is not pressed too.
      if (fired) eat(e)
      fired = false
    }
    // The system's own menu for a long press.
    const menu = (e: Event) => {
      if (e.target instanceof Element && e.target.closest(target)) e.preventDefault()
    }
    const cancel = () => {
      drop()
      fired = false
    }
    document.addEventListener('touchstart', start, { capture: true, passive: true })
    document.addEventListener('touchmove', move, { capture: true, passive: false })
    document.addEventListener('touchend', end, { capture: true })
    document.addEventListener('touchcancel', cancel, { capture: true })
    document.addEventListener('contextmenu', menu)
    return () => {
      drop()
      document.removeEventListener('touchstart', start, { capture: true })
      document.removeEventListener('touchmove', move, { capture: true })
      document.removeEventListener('touchend', end, { capture: true })
      document.removeEventListener('touchcancel', cancel, { capture: true })
      document.removeEventListener('contextmenu', menu)
    }
  }, [target])
}
