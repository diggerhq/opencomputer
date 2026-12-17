import { useEffect } from 'react'
import { BOX_DRAFT } from '../store/box'

// Put the cursor in the box (`r`, an ask's "Type the answer").
export const focusBox = () => document.querySelector<HTMLElement>(`[data-draft="${BOX_DRAFT}"]`)?.focus()

// The cursor is in the box on arriving at the default screen with a mouse or
// a trackpad (5.7), and again on each area opened.
export function useBoxFocus(key: string | null) {
  useEffect(() => {
    if (!key || !window.matchMedia('(pointer: fine)').matches) return
    const t = requestAnimationFrame(() => focusBox())
    return () => cancelAnimationFrame(t)
  }, [key])
}
