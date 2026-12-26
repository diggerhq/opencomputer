// MOCK for work 204 (not for merge): older turns drawn in brief.
// `?fold=a` turn briefs the agent wrote; `?fold=b` episodes, opening to turn
// briefs; `?fold=d` each turn's answer cut to its first paragraph, nothing new written.
import type { Item } from './transcript'
import { CHAPTERS, STORY } from '../demo-story'

export type FoldMode = 'a' | 'b' | 'd' | 'v'
type User = Extract<Item, { kind: 'user' }>
export type FoldData =
  | { mode: 'edge'; turns: number }
  | { mode: 'a' | 'd' | 'v'; turn: number; user: User; text: string; kept: Item[]; originals: Item[]; messages: number; steps: number }
  | { mode: 'b'; turns: number; text: string; from: string; to: string; inner: Item[] }

export const foldMode = (): FoldMode | null => {
  const m = new URLSearchParams(location.search).get('fold')
  return m === 'a' || m === 'b' || m === 'd' || m === 'v' ? m : null
}

const lede = (text: string) => text.split(/\n\s*\n/)[0]

export function foldMock(items: Item[], mode: FoldMode | null): Item[] {
  if (!mode) return items
  // Turns, each from the person's message.
  const turns: Item[][] = []
  for (const it of items) {
    if (it.kind === 'user' || !turns.length) turns.push([])
    turns[turns.length - 1].push(it)
  }
  const index = (t: Item[]) => {
    const m = /tn_story_(\d+)/.exec(t[0]?.key ?? '')
    return m ? Number(m[1]) : -1
  }
  const briefOf = (t: Item[], as: 'a' | 'd' | 'v'): Item | Item[] => {
    const i = index(t)
    const user = t[0]
    if (i < 0 || user.kind !== 'user') return t
    const rest = t.slice(1)
    const said = rest.filter((x) => x.kind === 'agent')
    const work = rest.find((x) => x.kind === 'work')
    const steps = work && work.kind === 'work' ? work.entries.filter((e) => e.kind === 'step').length : 0
    const last = said[said.length - 1]
    // Round 2: an answer that is already short is its own brief.
    if (as === 'v' && said.length === 1 && last.kind === 'agent' && last.text.length < 320 && !rest.some((x) => x.kind === 'file')) return t
    const text = as === 'v' ? VIEW[i] ?? '' : as === 'a' ? STORY[i].brief : last && last.kind === 'agent' ? lede(last.text) : ''
    const data: FoldData = { mode: as, turn: i, user, text, kept: rest.filter((x) => x.kind === 'file' || x.kind === 'ask'), originals: rest, messages: said.length, steps }
    return { kind: 'fold', key: `fold-${user.key}`, at: user.at, data } as unknown as Item
  }
  const keep = 1
  const old = turns.slice(0, Math.max(0, turns.length - keep))
  const recent = turns.slice(old.length).flat()
  if (mode === 'v') {
    const edge = { kind: 'fold', key: 'fold-edge', at: old[old.length - 1]?.[0].at ?? '', data: { mode: 'edge', turns: old.length } as FoldData } as unknown as Item
    return [...old.flatMap((t) => briefOf(t, mode)), ...(old.length ? [edge] : []), ...recent]
  }
  if (mode !== 'b') return [...old.flatMap((t) => briefOf(t, mode)), ...recent]
  const out: Item[] = []
  for (const ch of CHAPTERS) {
    const ts = old.filter((t) => index(t) >= ch.turns[0] && index(t) <= ch.turns[1])
    if (!ts.length) continue
    const inner = ts.flatMap((t) => briefOf(t, 'a'))
    const data: FoldData = { mode: 'b', turns: ts.length, text: ch.text, from: ts[0][0].at, to: ts[ts.length - 1][0].at, inner }
    out.push({ kind: 'fold', key: `chapter-${ch.turns[0]}`, at: ts[0][0].at, data } as unknown as Item)
  }
  return [...out, ...recent]
}

// Round 2 (`?fold=v`): a brief in the agent's own words, shaped by what the turn was.
const VIEW: string[] = [
  `Sketched five ways to fold a finished turn's work, after looking at how Codex, ChatGPT and Cursor do it.

Recommended **0 + C**: one line per turn at its end, opening to every step. About half the height. Folding the messages too (D) can wait.`,
  `Redrawn on the current app. **0 + C** still saves about half: −51% on desktop, −44% on a phone. Margin dots (A) are weaker now that the margin holds chevrons.`,
  `Built as [opencomputer #1571](https://github.com/diggerhq/opencomputer/pull/1571): one line per turn, above the answer. "Context compacted" and the lone "Thought" are off the page. Not tested in WebKit.`,
  `Pushed to #1571: one rule for the gap above every row (\`spacing.ts\`), the running line shaped like the finished one, and an opened fold holds its place. Safari and a real phone untested.`,
]

// The view of the thread: older turns in brief or in full, and what the person opened or closed by hand.
let state: { all: 'brief' | 'full'; turn: Record<string, boolean> } = { all: 'brief', turn: {} }
const subs = new Set<() => void>()
const set = (next: typeof state) => {
  state = next
  subs.forEach((f) => f())
}
export const view = {
  subscribe: (f: () => void) => (subs.add(f), () => void subs.delete(f)),
  get: () => state,
  all: (all: 'brief' | 'full') => set({ all, turn: {} }),
  turn: (key: string, open: boolean) => set({ ...state, turn: { ...state.turn, [key]: open } }),
}
