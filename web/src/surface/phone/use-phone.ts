import { useSyncExternalStore } from 'react'

// The phone's layout is for a window as narrow as a phone's, whatever runs it (work 195).
const QUERY = '(max-width: 700px)'

const subscribe = (cb: () => void) => {
  const m = matchMedia(QUERY)
  m.addEventListener('change', cb)
  return () => m.removeEventListener('change', cb)
}

export const usePhone = () =>
  useSyncExternalStore(subscribe, () => typeof matchMedia === 'function' && matchMedia(QUERY).matches, () => false)
