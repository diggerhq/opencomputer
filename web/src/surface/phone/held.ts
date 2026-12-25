import { create } from 'zustand'

// An answer given on the phone waits a moment before it goes (work 195): the
// card leaves at once and Undo takes it back. The server has no undo for an
// answer the agent has read, so the wait is the undo. Leaving the page sends
// what waits, rather than losing it.

export const HOLD_MS = 5000

type Held = { key: string; label: string; send: () => void; timer: ReturnType<typeof setTimeout> }

type HeldState = {
  held: Held[]
  hold(key: string, label: string, send: () => void): void
  undo(key: string): void
  flush(): void
}

export const useHeld = create<HeldState>((set, get) => {
  const fire = (key: string) => {
    const h = get().held.find((x) => x.key === key)
    if (!h) return
    set({ held: get().held.filter((x) => x.key !== key) })
    h.send()
  }
  return {
    held: [],
    hold(key, label, send) {
      if (get().held.some((x) => x.key === key)) return
      const timer = setTimeout(() => fire(key), HOLD_MS)
      set({ held: [...get().held, { key, label, send, timer }] })
    },
    undo(key) {
      const h = get().held.find((x) => x.key === key)
      if (!h) return
      clearTimeout(h.timer)
      set({ held: get().held.filter((x) => x.key !== key) })
    },
    flush() {
      for (const h of get().held) {
        clearTimeout(h.timer)
        fire(h.key)
      }
    },
  }
})

if (typeof window !== 'undefined') {
  const flush = () => useHeld.getState().flush()
  addEventListener('pagehide', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
}

// A Needs you row's key: the same for the card on home and the question's screen.
export const heldKey = (kind: string, id: string) => `${kind}:${id}`
