import { create } from 'zustand'
import type { NeedRow } from '@opencomputer/sdk/computer'
import { useHome, useSurface } from '../hooks'
import { tick } from './press'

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

// A line of a toast: enough to see it is the right one.
const short = (s: string) => (s.length > 26 ? `${s.slice(0, 24).trimEnd()}…` : s)

// Answers a row by its key, with Undo while it waits.
export function useAnswer() {
  const surface = useSurface()
  return (key: string, label: string, send: () => void, undone?: () => void) => {
    if (waits.has(key)) return
    tick()
    waits.set(key, { send, timer: setTimeout(() => go(key), HOLD_MS) })
    show()
    surface.toast({
      text: `Answered: ${short(label)}`,
      ms: HOLD_MS,
      undo: () => {
        // Too late: it went.
        if (!take(key)) return
        show()
        undone?.()
      },
    })
  }
}

// Answers an agent's question, by one of its options or in the person's words.
export function useAnswerNeed() {
  const surface = useSurface()
  const answer = useAnswer()
  return (need: NeedRow, a: { option: number } | { text: string }, undone?: () => void) =>
    answer(
      heldKey('need', need.id),
      'text' in a ? a.text : (need.options?.[a.option]?.label ?? ''),
      () => surface.answerNeed(need.id, a),
      undone,
    )
}

if (typeof window !== 'undefined') {
  const flush = () => [...waits.keys()].forEach(go)
  addEventListener('pagehide', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
}

// The question of home being answered in its box, in the person's words: a need's id.
export const useReply = create<{ need: string | null }>(() => ({ need: null }))

// A Needs you row's key.
export const heldKey = (kind: string, id: string) => `${kind}:${id}`

// Home's Needs you without what is answered and waits to go: the count beside Home says what home shows.
export function useNeedsYou() {
  const held = useHeld((s) => s.held)
  return useHome().needsYou.filter((r) => !held.includes(heldKey(r.kind, r.id)))
}
