// MOCK for work 204 (not for merge): older turns drawn in brief.
// `?fold=a` turn briefs the agent wrote; `?fold=b` episodes, opening to turn
// briefs; `?fold=d` each turn's answer cut to its first paragraph, nothing new written.
import type { Item } from './transcript'
import { CHAPTERS, STORY } from '../demo-story'

export type FoldMode = 'a' | 'b' | 'd'
type User = Extract<Item, { kind: 'user' }>
export type FoldData =
  | { mode: 'a' | 'd'; turn: number; user: User; text: string; kept: Item[]; originals: Item[]; messages: number; steps: number }
  | { mode: 'b'; turns: number; text: string; from: string; to: string; inner: Item[] }

export const foldMode = (): FoldMode | null => {
  const m = new URLSearchParams(location.search).get('fold')
  return m === 'a' || m === 'b' || m === 'd' ? m : null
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
  const briefOf = (t: Item[], as: 'a' | 'd'): Item | Item[] => {
    const i = index(t)
    const user = t[0]
    if (i < 0 || user.kind !== 'user') return t
    const rest = t.slice(1)
    const said = rest.filter((x) => x.kind === 'agent')
    const work = rest.find((x) => x.kind === 'work')
    const steps = work && work.kind === 'work' ? work.entries.filter((e) => e.kind === 'step').length : 0
    const last = said[said.length - 1]
    const text = as === 'a' ? STORY[i].brief : last && last.kind === 'agent' ? lede(last.text) : ''
    const data: FoldData = { mode: as, turn: i, user, text, kept: rest.filter((x) => x.kind === 'file' || x.kind === 'ask'), originals: rest, messages: said.length, steps }
    return { kind: 'fold', key: `fold-${user.key}`, at: user.at, data } as unknown as Item
  }
  const keep = 1
  const old = turns.slice(0, Math.max(0, turns.length - keep))
  const recent = turns.slice(old.length).flat()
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
