import { createContext, useContext, useLayoutEffect, useRef } from 'react'

// True inside the phone's layout (work 195): a thread's back arrow goes back, rather than to a list beside it.
export const PhoneContext = createContext(false)
export const useIsPhone = () => useContext(PhoneContext)

// Where each screen was scrolled to, for this page's life: coming back lands where the person left.
const kept = new Map<string, number>()

export function useKeptScroll(key: string, find: (el: HTMLElement) => HTMLElement | null = (el) => el) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current && find(ref.current)
    if (!el) return
    el.scrollTop = kept.get(key) ?? 0
    const on = () => kept.set(key, el.scrollTop)
    el.addEventListener('scroll', on, { passive: true })
    return () => el.removeEventListener('scroll', on)
    // `find` says where the scrolling element is, which does not change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return ref
}
