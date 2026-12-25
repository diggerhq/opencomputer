import type { ThreadView } from '../store/views'

// How many Move under shows before anything is typed.
export const MOVE_SHORT = 5

// What Move under shows for what was typed: with nothing, the few most lately at work; with words,
// every target whose title has them. `more`: the targets left out, which typing finds.
export function movePicks(targets: ThreadView[], q: string): { shown: ThreadView[]; more: number } {
  const recent = [...targets].sort((a, b) => b.session.lastActiveAt.localeCompare(a.session.lastActiveAt))
  const words = q.trim().toLowerCase()
  if (!words) return { shown: recent.slice(0, MOVE_SHORT), more: Math.max(0, recent.length - MOVE_SHORT) }
  return { shown: recent.filter((t) => t.title.toLowerCase().includes(words)), more: 0 }
}
