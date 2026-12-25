import type { OpRow } from '@opencomputer/sdk/computer'
import type { Item } from './transcript'

// A message the person sent Elsewhere (work 182), as the server's `route` op has it.
export interface RouteView {
  id: string
  at: number
  text: string
  // The thread it was written in, and the one it went to (or waits for a yes to go to).
  from: string | null
  to: string | null
  // `arranged`: it was about their threads themselves, and `edit` is what was done.
  state: 'asking' | 'confirm' | 'sent' | 'arranged'
  // A new thread was started for it.
  started: boolean
  // …that carries on from this conversation, knowing what was said in it (work 196).
  forked?: boolean
  why: string | null
  turnId: string | null
  // Sent to a thread at work, whose agent has not come to it yet.
  waits?: boolean
  edit?: RouteEdit
}

// What a message asked of the person's threads came to, in the server's words.
export interface RouteEdit {
  // The op one Undo takes back; null when all of it waits for their word.
  op: string | null
  did: string | null
  // Open proposals: each waits for their yes.
  offers: { proposalId: string; kind: 'done' | 'move'; what: string }[]
  left: string | null
}

type RouteArgs = Omit<RouteView, 'id' | 'at' | 'from'> & { from: { sid: string } | null }

export const routeView = (op: OpRow): RouteView => {
  const a = op.args as unknown as RouteArgs
  return { ...a, id: op.id, at: op.at, from: a.from?.sid ?? null }
}

// How long where it went is news: Not that is offered, and one with no conversation to be in is shown on home.
export const LATELY_MS = 60 * 60_000
const SHOWN = 3

// What was sent Elsewhere from thread `sid`, as messages of its conversation: each stays where it was
// written and says where it went. One waiting for the person's yes is `held`: it belongs at the end.
export function sentItems(ops: Iterable<OpRow>, sid: string): { placed: Item[]; held: Item[] } {
  const placed: Item[] = []
  const held: Item[] = []
  for (const op of ops) {
    if (op.name !== 'route') continue
    const r = routeView(op)
    // Sent back to this thread by the person: it is a message here like any other.
    if (r.from !== sid || (r.state === 'sent' && r.to === sid && !r.why)) continue
    const item: Item = { kind: 'sent', key: op.id, op, at: new Date(op.at).toISOString() }
    if (r.state === 'confirm') held.push(item)
    else placed.push(item)
  }
  return { placed, held }
}

// What is shown above the box because its own conversation is not on screen (`sid`; null: home): one that
// waits for the person's yes, wherever they are, since it is not delivered until they say; and on home,
// one whose thread is deleted, lately.
export function receipts(ops: Iterable<OpRow>, sid: string | null, seen: readonly string[], now: number): RouteView[] {
  const waits: RouteView[] = []
  const lost: RouteView[] = []
  for (const op of ops) {
    if (op.name !== 'route') continue
    const r = routeView(op)
    if (r.state === 'confirm') {
      if (r.from === null || r.from !== sid) waits.push(r)
    } else if (sid === null && r.from === null && !seen.includes(r.id) && now - r.at < LATELY_MS) lost.push(r)
  }
  const byTime = (a: RouteView, b: RouteView) => a.at - b.at
  return [...waits, ...lost.sort(byTime).slice(-SHOWN)].sort(byTime)
}

// The message of turn `turn` began a fork of the thread it was sent from (work 196).
export function beganFork(ops: Iterable<OpRow>, turn: string): boolean {
  for (const op of ops) if (op.name === 'route' && op.args.turnId === turn) return !!routeView(op).forked
  return false
}

// The thread the message of turn `turn` was sent from.
export function sentFrom(ops: Iterable<OpRow>, turn: string): string | null {
  for (const op of ops) {
    if (op.name !== 'route') continue
    const r = routeView(op)
    if (r.turnId === turn && r.state === 'sent' && r.from !== r.to) return r.from
  }
  return null
}
