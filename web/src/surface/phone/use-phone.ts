import { useSyncExternalStore } from 'react'

// The phone's layout is for a window as narrow as a phone's, whatever runs it (work 195). In classes it
// is `phone:`, and `wide:` is the rest (index.css).
export const PHONE = '(max-width: 700px)'
/** A phone itself, not a narrow window on a desk. */
export const PHONE_TOUCH = `${PHONE} and (hover: none)`

const matches = (query: string) => typeof matchMedia === 'function' && matchMedia(query).matches
export const onPhone = () => matches(PHONE_TOUCH)

const subscribe = (cb: () => void) => {
  const m = matchMedia(PHONE)
  m.addEventListener('change', cb)
  return () => m.removeEventListener('change', cb)
}

export const usePhone = () =>
  useSyncExternalStore(subscribe, () => matches(PHONE), () => false)
