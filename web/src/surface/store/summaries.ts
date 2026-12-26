// Work 204: an older turn read back in the agent's own summary of it. The
// summary is what the agent gave `turn` on page_edit as the turn ended
// (transcript.ts puts it on the turn's last message); here the turns that have
// one, and are older ones, are drawn as the person's message and that summary,
// with the turn as it was written one press away.
//
// Invariants: it is a view, and no message is changed or lost. Which turns are
// older is settled when the thread is opened (`edge`, the last message the
// person had sent by then), so nothing closes under a reader. A turn with no
// summary, one still running, and one that waits for an answer are as written.
// An opened turn's messages are the transcript's own rows, so a link, a
// highlight or find lands on them as anywhere else.

import type { Item } from './transcript'

type User = Extract<Item, { kind: 'user' }>
export type SummaryItem = Extract<Item, { kind: 'summary' }>

/** What the reader chose in one thread: every older turn as written, single turns either way, and the turn find is in; and whether it has a summarised turn. */
export type TurnView = { all: boolean; turn: Readonly<Record<string, boolean>>; at: string | null; some: boolean }
const NONE: TurnView = { all: false, turn: {}, at: null, some: false }

const views = new Map<string, TurnView>()
const subs = new Set<() => void>()
const set = (sid: string, next: TurnView) => {
  views.set(sid, next)
  for (const f of subs) f()
}

export const turnView = {
  subscribe: (f: () => void) => (subs.add(f), () => void subs.delete(f)),
  get: (sid: string): TurnView => views.get(sid) ?? NONE,
  /** The whole thread: what was opened or closed by hand goes with it. */
  all: (sid: string, all: boolean) => set(sid, { ...turnView.get(sid), all, turn: {}, at: null }),
  turn: (sid: string, key: string, open: boolean) => set(sid, { ...turnView.get(sid), turn: { ...turnView.get(sid).turn, [key]: open } }),
  /** Whether the thread has a summarised turn at all: without one there is nothing to turn. */
  some: (sid: string, some: boolean) => turnView.get(sid).some !== some && set(sid, { ...turnView.get(sid), some }),
  /** The turn find is in: open while it is, as it was after. */
  at: (sid: string, at: string | null) => turnView.get(sid).at !== at && set(sid, { ...turnView.get(sid), at }),
}

export type Summarised = {
  items: Item[]
  /** The turn each message of a summarised turn is in, open or not. */
  inside: ReadonlyMap<string, string>
  /** Each summary the reader has not turned to its original: its row, its words and the messages it stands for. */
  sums: readonly { key: string; text: string; of: readonly string[] }[]
}

const plain: Summarised = { items: [], inside: new Map(), sums: [] }

/** `items` with the summarised older turns drawn in short. `edge`: the key of the last message the person had sent when the thread was opened. */
export function summarised(items: Item[], edge: string | null, view: TurnView): Summarised {
  const until = edge ? items.findIndex((i) => i.key === edge) : -1
  if (until <= 0) return { ...plain, items }
  const out: Item[] = []
  const inside = new Map<string, string>()
  const sums: { key: string; text: string; of: string[] }[] = []
  let from = 0
  const turn = (to: number) => {
    const user = items[from]
    const rest = items.slice(from + 1, to)
    const texts = rest.flatMap((i) => (i.kind === 'agent' && i.sum ? [i.sum] : []))
    const whole =
      user?.kind === 'user' && !user.state && texts.length > 0 &&
      rest.every((i) => (i.kind === 'ask' ? i.ask.status !== 'open' : i.kind === 'work' ? i.settled : i.kind !== 'user' && !(i.kind === 'agent' && i.streaming)))
    if (!whole) return void out.push(...items.slice(from, to))
    const chosen = view.turn[user.key] ?? view.all
    const open = chosen || view.at === user.key
    const steps = rest.flatMap((i) => (i.kind === 'work' ? i.entries.filter((e) => e.kind === 'step') : []))
    const sum: SummaryItem = {
      kind: 'summary',
      key: `sum-${user.key}`,
      at: user.at,
      turn: user.key,
      text: texts.join('\n\n'),
      open,
      messages: rest.filter((i) => i.kind === 'agent').length,
      steps: steps.length,
      failed: steps.filter((s) => s.kind === 'step' && s.status === 'failed').length,
      files: rest.flatMap((i) => (i.kind === 'file' ? [i.file.attachment.name] : [])),
    }
    for (const i of rest) inside.set(i.key, user.key)
    // One that find holds open is in summary again once find moves on: its words still count.
    if (!chosen) sums.push({ key: sum.key, text: sum.text, of: rest.map((i) => i.key) })
    if (open) return void out.push(user, sum, ...rest)
    out.push({ ...user, brief: true }, sum)
  }
  for (let i = 1; i <= until; i++) {
    if (items[i].kind !== 'user' || (items[i] as User).state) continue
    turn(i)
    from = i
  }
  out.push(...items.slice(from))
  return { items: out, inside, sums }
}
