import type { OpRow } from '@opencomputer/sdk/computer'
import { readRow, type Rows } from './rows'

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

const routeView = (op: OpRow): RouteView => {
  const a = op.args as unknown as RouteArgs
  return { ...a, id: op.id, at: op.at, from: a.from?.sid ?? null }
}

// A receipt says what just happened: after this it is history, which the threads themselves hold.
const SHOWN_MS = 60 * 60_000
const SHOWN = 3

// The receipts under a conversation (`sid`), or on home (null: its thread is deleted): what was sent from it lately. One that
// waits for the person's yes is shown wherever they are, since it is not delivered until they say.
export function receipts(ops: Iterable<OpRow>, sid: string | null, seen: readonly string[], now: number): RouteView[] {
  const out: RouteView[] = []
  for (const op of ops) {
    if (op.name !== 'route') continue
    const r = routeView(op)
    if (r.state === 'confirm') out.push(r)
    else if (r.from === sid && !seen.includes(r.id) && now - r.at < SHOWN_MS) out.push(r)
  }
  out.sort((a, b) => a.at - b.at)
  const over = (r: RouteView) => r.state === 'sent' || r.state === 'arranged'
  return [...out.filter(over).slice(-SHOWN), ...out.filter((r) => !over(r))].sort((a, b) => a.at - b.at)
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

export const actorOn = (rows: Rows, me: string): boolean => readRow((id) => rows.pref.get(id), me, 'actor')?.value === true
