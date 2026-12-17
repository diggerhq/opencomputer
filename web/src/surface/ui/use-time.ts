import { useEffect, useState } from 'react'

// The clocks a conversation and its dock share.

// A message is drawn as sent at once (B2): "Sending…" only once sending is
// slow, so the usual echo, a moment later, changes nothing drawn.
export const SLOW_SEND_MS = 1500

export function useLate(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!on) return
    const t = setTimeout(() => setLate(true), ms)
    return () => {
      clearTimeout(t)
      setLate(false)
    }
  }, [on, ms])
  return on && late
}

// The time now, kept current while `on`.
export function useNow(on: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [on, ms])
  return now
}
