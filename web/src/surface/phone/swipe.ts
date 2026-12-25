import { useEffect, type RefObject } from 'react'
import type { Pane } from '../host'
import { useSurface } from '../hooks'

// On a phone the list is to the left of the page and what is in a thread to its right, as they stand
// on a wide screen (work 195). A finger drawn sideways, anywhere on the page, brings one in or puts it
// away, and it stays under the finger until let go. `[data-pane-of]` is the panel, `[data-scrim-of]`
// what darkens the page behind it; at rest their classes place them.

// The outer edges are the system's own way back.
const EDGE = 24
// A swipe from there is ours only once the system has clearly not taken it.
const EDGE_CLEAR = 36
// Less is a tap that shook.
const SLOP = 6
// Faster than this, in px a ms, the way it was going decides; slower, whichever side is nearer.
const FLICK = 0.3
const MS = 250

const iOS = typeof CSS !== 'undefined' && CSS.supports('-webkit-touch-callout', 'none')

/** Whether something under the finger moves sideways itself: wide code, a table, text being selected. */
function taken(target: Element, root: Element, right: boolean): boolean {
  if (getSelection()?.type === 'Range') return true
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (el === document.activeElement && el.matches('input, textarea, [contenteditable="true"]')) return true
    const room = el.scrollWidth - el.clientWidth
    if (room > 1 && /auto|scroll/.test(getComputedStyle(el).overflowX) && (right ? el.scrollLeft > 0 : el.scrollLeft < room - 1)) return true
  }
  return false
}

export function useSwipes(ref: RefObject<HTMLElement | null>) {
  const surface = useSurface()
  useEffect(() => {
    const root = ref.current
    if (!root) return
    let touch: { x: number; y: number; t: number; edge: boolean } | null = null
    let drag: { pane: Pane; panel: HTMLElement; scrim: HTMLElement | null; width: number; from: number; x: number; at: number; seen: { x: number; t: number }[] } | null = null
    let rest: ReturnType<typeof setTimeout> | undefined
    let clear = () => {}

    // `at`: 0 away, 1 in.
    const place = (d: NonNullable<typeof drag>, at: number) => {
      d.at = at
      d.panel.style.translate = `${(d.pane === 'threads' ? at - 1 : 1 - at) * d.width}px 0`
      if (d.scrim) d.scrim.style.opacity = `${at}`
    }
    const begin = (target: Element, x: number, right: boolean) => {
      const { loc } = surface.get()
      // A review is a page over the thread: nothing is beside it.
      if (loc.result) return null
      const pane = loc.pane ?? (right ? 'threads' : 'side')
      if (loc.pane ? right === (pane === 'threads') : taken(target, root, right)) return null
      const panel = root.querySelector<HTMLElement>(`[data-pane-of="${pane}"]`)
      if (!panel) return null
      // Caught on its way, it goes on from where it is.
      const box = panel.getBoundingClientRect()
      const from = pane === 'threads' ? 1 + box.left / box.width : (innerWidth - box.left) / box.width
      clearTimeout(rest)
      clear()
      const scrim = root.querySelector<HTMLElement>(`[data-scrim-of="${pane}"]`)
      const parts = scrim ? [panel, scrim] : [panel]
      for (const el of parts) el.style.transitionDuration = '0s'
      clear = () => {
        for (const el of parts) el.style.translate = el.style.opacity = el.style.transitionDuration = ''
        clear = () => {}
      }
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      return { pane, panel, scrim, width: box.width, from, x, at: from, seen: [] }
    }

    const start = (e: TouchEvent) => {
      if (drag) return end()
      const t = e.touches[0]
      const edge = t.clientX < EDGE || t.clientX > innerWidth - EDGE
      touch = e.touches.length > 1 || (edge && iOS) ? null : { x: t.clientX, y: t.clientY, t: e.timeStamp, edge }
    }
    const move = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!touch || !(e.target instanceof Element)) return
      if (!drag) {
        const dx = t.clientX - touch.x
        const dy = t.clientY - touch.y
        if (Math.hypot(dx, dy) < SLOP) return
        // Up or down is the page's own.
        if (Math.abs(dx) < 1.3 * Math.abs(dy)) return void (touch = null)
        if (touch.edge && Math.abs(dx) < EDGE_CLEAR) return
        drag = begin(e.target, t.clientX, dx > 0)
        if (!drag) return void (touch = null)
        // A quick flick may be a move or two: its speed counts from where the finger came down.
        drag.seen.push(touch)
      }
      if (e.cancelable) e.preventDefault()
      const by = ((t.clientX - drag.x) / drag.width) * (drag.pane === 'threads' ? 1 : -1)
      place(drag, Math.min(1, Math.max(0, drag.from + by)))
      drag.seen = [...drag.seen.filter((s) => e.timeStamp - s.t < 80), { x: t.clientX, t: e.timeStamp }]
    }
    const settle = (speed: number) => {
      if (!drag) return
      const d = drag
      drag = touch = null
      const inward = d.pane === 'threads' ? speed : -speed
      const open = Math.abs(speed) > FLICK ? inward > 0 : d.at > 0.5
      const left = (open ? 1 - d.at : d.at) * d.width
      const ms = Math.round(Math.min(MS, Math.max(120, left / Math.max(Math.abs(speed), d.width / MS))))
      for (const el of [d.panel, d.scrim]) if (el) el.style.transitionDuration = `${ms}ms`
      place(d, open ? 1 : 0)
      if (open !== (surface.get().loc.pane === d.pane)) {
        if (open) surface.openPane(d.pane)
        else surface.closePane()
      }
      rest = setTimeout(() => clear(), ms + 60)
    }
    const end = (e?: TouchEvent) => {
      touch = null
      if (!drag) return
      // Held still before it was let go, it was not thrown.
      const seen = drag.seen.filter((s) => !e || e.timeStamp - s.t < 80)
      const [a, b] = [seen[0], seen[seen.length - 1]]
      settle(a && b && b.t > a.t ? (b.x - a.x) / (b.t - a.t) : 0)
    }
    // The system took it: back to how it was.
    const cancel = () => {
      touch = null
      if (!drag) return
      drag.at = surface.get().loc.pane === drag.pane ? 1 : 0
      settle(0)
    }

    root.addEventListener('touchstart', start, { passive: true })
    root.addEventListener('touchmove', move, { passive: false })
    root.addEventListener('touchend', end)
    root.addEventListener('touchcancel', cancel)
    return () => {
      root.removeEventListener('touchstart', start)
      root.removeEventListener('touchmove', move)
      root.removeEventListener('touchend', end)
      root.removeEventListener('touchcancel', cancel)
      clearTimeout(rest)
      clear()
    }
  }, [ref, surface])
}
