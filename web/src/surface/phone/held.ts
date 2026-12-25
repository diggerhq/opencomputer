import { create } from 'zustand'
import { useSurface } from '../hooks'

// An answer given on the phone waits a moment before it goes (work 195): the
// row leaves at once and the toast's Undo takes it back. The server has no undo
// for an answer the agent has read, so the wait is the undo. Leaving the page
// sends what waits, rather than losing it.

const HOLD_MS = 5000

const waits = new Map<string, { send: () => void; timer: ReturnType<typeof setTimeout> }>()

// The keys of the answers that wait to go: what they answer is off the screen.
export const useHeld = create<{ held: string[] }>(() => ({ held: [] }))

function take(key: string) {
  const w = waits.get(key)
  if (!w) return null
  clearTimeout(w.timer)
  waits.delete(key)
  return w
}
const show = () => useHeld.setState({ held: [...waits.keys()] })

function go(key: string) {
  // Sent before it is shown again, so the row does not come back for a frame.
  take(key)?.send()
  show()
}

// Answers a row by its key, with Undo while it waits.
export function useAnswer() {
  const surface = useSurface()
  return (key: string, label: string, send: () => void) => {
    if (waits.has(key)) return
    waits.set(key, { send, timer: setTimeout(() => go(key), HOLD_MS) })
    show()
    surface.toast({
      text: `Answered: ${label}`,
      ms: HOLD_MS,
      undo: () => {
        take(key)
        show()
      },
    })
  }
}

if (typeof window !== 'undefined') {
  const flush = () => [...waits.keys()].forEach(go)
  addEventListener('pagehide', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
}

// A Needs you row's key: the same for the row on home and the question's screen.
export const heldKey = (kind: string, id: string) => `${kind}:${id}`
