import { create } from 'zustand'
import type { NeedRow, ResultRow } from '@opencomputer/sdk/computer'
import { useHome, useSurface } from './hooks'
import { useIsPhone } from './phone/context'
import { mergeable, pullNumber } from './store/pulls'

// What is pressed on a phone and cannot be taken back once it has gone, an answer or a merge, waits a
// moment first (work 195): the row leaves at once and the toast's Undo brings it back. The server has
// no undo for an answer the agent has read, so the wait is the undo. Leaving the page sends what
// waits, rather than losing it.

const HOLD_MS = 5000

const waits = new Map<string, { send: () => void; timer: ReturnType<typeof setTimeout> }>()

// The keys of what waits to go: what it was pressed on is off the screen.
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

// Holds one thing by its key, with Undo while it waits.
function useHold() {
  const surface = useSurface()
  return (key: string, text: string, send: () => void, undone?: () => void) => {
    if (waits.has(key)) return
    surface.host.tick?.()
    waits.set(key, { send, timer: setTimeout(() => go(key), HOLD_MS) })
    show()
    surface.toast({
      text,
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

// A line of a toast: enough to see it is the right one.
const short = (s: string) => (s.length > 26 ? `${s.slice(0, 24).trimEnd()}…` : s)

// Answers a row by its key.
export function useAnswer() {
  const hold = useHold()
  return (key: string, label: string, send: () => void, undone?: () => void) => hold(key, `Answered: ${short(label)}`, send, undone)
}

// Answers an agent's question, by one of its options or in the person's words, typed as the draft `box`:
// undone, or refused by the server, they are in it again.
export function useAnswerNeed() {
  const surface = useSurface()
  const answer = useAnswer()
  return (need: NeedRow, a: { option: number } | { text: string; box: string }, undone?: () => void) => {
    const key = heldKey('need', need.id)
    if (!('text' in a)) return answer(key, need.options?.[a.option]?.label ?? '', () => surface.answerNeed(need.id, a))
    const { text, box } = a
    answer(
      key,
      text,
      () => surface.answerNeed(need.id, { text }, box),
      () => {
        surface.setDraft(box, text)
        undone?.()
      },
    )
  }
}

// Whether a click merges it now: not while a merge of it waits for its Undo.
export function useMergeable(pull: ResultRow | undefined) {
  const held = useHeld((s) => !!pull && s.held.includes(heldKey('merge', pull.id)))
  return !!pull && !held && mergeable(pull)
}

// Merges a pull request, as the person sees it now. One click on the wide layout, whose Undo is a
// revert (work 118); a tap slips more easily, so on a phone it can be undone before anything is merged.
export function useMerge() {
  const surface = useSurface()
  const hold = useHold()
  const phone = useIsPhone()
  return (pull: ResultRow) => {
    if (!phone) return surface.merge(pull.id)
    const head = pull.pull?.head
    hold(heldKey('merge', pull.id), `Merging #${pullNumber(pull) ?? ''}`, () => surface.merge(pull.id, head))
  }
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

// The key of what is held: a Needs you row's, or a merge's.
export const heldKey = (kind: string, id: string) => `${kind}:${id}`

// Home's Needs you without what is answered and waits to go: the count beside Home says what home shows.
export function useNeedsYou() {
  const held = useHeld((s) => s.held)
  return useHome().needsYou.filter((r) => !held.includes(heldKey(r.kind, r.id)))
}
