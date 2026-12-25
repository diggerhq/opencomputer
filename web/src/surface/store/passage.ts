import type { ApiEvent, HighlightRow, OpRow } from '@opencomputer/sdk/computer'
import { routeView, type RouteView } from './routes'
import { messageKeyOf } from './transcript'

// Work 194: a passage of a message, named by the message's event and the passage's words, and the
// address that leads to it. The address is `/t/<thread>?at=<event>&q=<words>`.

// The words that name a passage: all of a short one, the two ends of a long one. Spaces and line ends
// are one space, since text read across blocks is not the text of the page.
export function passageKey(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= 150) return t
  // Never half of a character made of two.
  const head = t.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '')
  const tail = t.slice(-50).replace(/^[\uDC00-\uDFFF]/, '')
  return `${head.trim()}…${tail.trim()}`
}

export interface ThreadRef {
  id: string
  at: number | null
  q: string | null
}

/** The thread an address leads to, whatever its host, and the place in it. */
export function threadRef(href: string | undefined): ThreadRef | null {
  const m = /\/t\/(cs_[a-z0-9]+)(?:\?([^\s)#]*))?/.exec(href ?? '')
  if (!m) return null
  const p = new URLSearchParams((m[2] ?? '').replace(/&amp;/g, '&'))
  const at = Number.parseInt(p.get('at') ?? '', 10)
  return Number.isFinite(at) ? { id: m[1], at, q: p.get('q') || null } : { id: m[1], at: null, q: null }
}

/** `name` linked to `url`, as markdown. */
export const linked = (name: string, url: string | null): string => {
  const label = name.replace(/[[\]\\]/g, '').replace(/\s+/g, ' ').trim() || 'a thread'
  return url ? `[${label}](${url})` : label
}

// ---- Look at this: a passage sent Elsewhere, with where it is from ----

const LOOK = 'Look at this, from '
const LONGEST = 4000

export function lookText(from: string, passage: string): string {
  const t = passage.trim()
  const cut = t.length > LONGEST ? `${t.slice(0, LONGEST).replace(/[\uD800-\uDBFF]$/, '').trimEnd()} …` : t
  if (!cut) return LOOK + from
  return `${LOOK}${from}:\n\n${cut.replace(/^(?=.)/gm, '> ').replace(/^$/gm, '>')}`
}

/** What `lookText` wrote, read back; null for any other message. */
export function lookOf(text: string): { ref: ThreadRef | null; passage: string } | null {
  const m = /^Look at this, from ([^\n]*?)(?::\n\n((?:>[^\n]*(?:\n|$))+))?$/.exec(text.trimEnd())
  if (!m) return null
  return { ref: threadRef(/\]\(([^)\s]*)\)$/.exec(m[1])?.[1]), passage: (m[2] ?? '').replace(/^> ?/gm, '').trim() }
}

/** Where the passage of event `at` that `q` names was sent, for its highlight. */
export function sentOf(ops: Iterable<OpRow>, sid: string, at: number, q: string): RouteView[] {
  const out: RouteView[] = []
  for (const op of ops) {
    if (op.name !== 'route') continue
    const r = routeView(op)
    if (r.from !== sid || r.state === 'arranged') continue
    const ref = lookOf(r.text)?.ref
    if (ref && ref.id === sid && ref.at === at && ref.q === q) out.push(r)
  }
  return out.sort((a, b) => a.at - b.at)
}

// ---- a thread's highlights ----

/** In the order they are read. */
export const highlightsOf = (rows: Iterable<HighlightRow>, sid: string): HighlightRow[] =>
  [...rows].filter((h) => h.sessionId === sid).sort((a, b) => a.atSeq - b.atSeq || (a.createdAt < b.createdAt ? -1 : 1))

// ---- a drawn message and its event ----

/** The event a drawn message is: what `?at=` names. Not found by time, since a message the agent read later is drawn there. */
export const seqOf = (events: readonly ApiEvent[] | undefined, key: string): number | null =>
  events?.find((e) => messageKeyOf(e) === key)?.seq ?? null
