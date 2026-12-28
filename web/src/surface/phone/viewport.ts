import { useEffect, useLayoutEffect, type RefObject } from 'react'

// What a phone's keyboard leaves of the window (work 195). iOS lays the page out as if the keyboard
// were not there and slides it up to show the field; Android makes the window shorter. Either way the
// surface is given the part that shows, so its foot stands on the keyboard and its head stays put.
// `data-keyboard` on it says the keyboard is up.

const FIELD = 'input, textarea, [contenteditable="true"]'
// Less than any keyboard, more than a browser's own bars, which come and go.
const KEYBOARD_PX = 140
// A finger that has moved this far is dragging, not pressing.
const DRAG_PX = 16

export function useViewport(ref: RefObject<HTMLElement | null>) {
  // Not a layout effect: `ref` is an ancestor's, set after this component's own.
  useEffect(() => {
    const el = ref.current
    const vv = window.visualViewport
    if (!el || !vv) return
    // The tallest the window has been at this width: turned round, it starts again.
    let tallest = { width: 0, height: 0 }
    const fit = () => {
      // Zoomed in by hand: the person is moving about in the page.
      if (vv.scale > 1.01) return
      if (tallest.width !== innerWidth) tallest = { width: innerWidth, height: 0 }
      tallest.height = Math.max(tallest.height, vv.height)
      const up = tallest.height - vv.height > KEYBOARD_PX && !!document.activeElement?.matches(FIELD)
      el.toggleAttribute('data-keyboard', up)
      el.style.height = up ? `${vv.height}px` : ''
      el.style.top = up ? `${vv.offsetTop}px` : ''
      // The text's share is of what shows: iOS counts what is behind the keyboard in `dvh`.
      if (up) el.style.setProperty('--composer-max', `${Math.round(vv.height * 0.4)}px`)
      else el.style.removeProperty('--composer-max')
      sayFoot()
    }
    // The keyboard is on its way down, which iOS says only once it is there: until then the surface, held
    // where the window was, would ride down with it and jump back.
    const left = (e: FocusEvent) => {
      if (e.relatedTarget instanceof Element && e.relatedTarget.matches(FIELD)) return
      el.removeAttribute('data-keyboard')
      el.style.height = el.style.top = ''
      el.style.removeProperty('--composer-max')
      sayFoot()
    }
    // A drag on what is behind the box puts the keyboard away, as a conversation's does.
    let from: number | null = null
    const down = (e: TouchEvent) => {
      const behind = e.target instanceof Element && !e.target.closest('[data-foot]')
      from = behind && el.hasAttribute('data-keyboard') ? e.touches[0].clientY : null
    }
    const drag = (e: TouchEvent) => {
      if (from === null || Math.abs(e.touches[0].clientY - from) < DRAG_PX) return
      from = null
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    }
    fit()
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    el.addEventListener('focusout', left)
    el.addEventListener('touchstart', down, { passive: true })
    el.addEventListener('touchmove', drag, { passive: true })
    return () => {
      vv.removeEventListener('resize', fit)
      vv.removeEventListener('scroll', fit)
      el.removeEventListener('focusout', left)
      el.removeEventListener('touchstart', down)
      el.removeEventListener('touchmove', drag)
      el.removeAttribute('data-keyboard')
      el.style.height = el.style.top = ''
      el.style.removeProperty('--composer-max')
    }
  }, [ref])
}

// How far the top of the foot is from the window's bottom, for what floats above it: a toast.
function sayFoot() {
  const foot = document.querySelector('[data-foot]')
  if (!foot) return
  const html = document.documentElement
  html.style.setProperty('--foot', `${Math.round(html.clientHeight - foot.getBoundingClientRect().top)}px`)
}

// The foot grows with what is written in it.
export function useFootSize(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    if (!ref.current) return
    const sized = new ResizeObserver(sayFoot)
    sized.observe(ref.current)
    return () => sized.disconnect()
  }, [ref])
}
