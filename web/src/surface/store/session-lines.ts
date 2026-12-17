import type { SessionRow, Subagent } from '@opencomputer/sdk/computer'
import type { AreaRows, Index } from './area-rows'
import { sessionAskLine, workTitle } from './area-views'
import { clock, daysAgo, ms } from './times'

// The in-depth view's rows (design 025 sections 5.6 and 8.12.4): every
// session that ever ran, one line each, with its helpers and its running
// sub-agents nested under it; the filters the address keeps; the counts above
// the table and the total at its foot; and the days the table is grouped by.

export type SessionState = 'running' | 'stuck' | 'asking' | 'idle' | 'failed' | 'stopped'
export const SESSION_STATES: readonly SessionState[] = ['running', 'stuck', 'asking', 'failed', 'idle', 'stopped']
export const STATE_WORD: Record<SessionState, string> = {
  running: 'running',
  stuck: 'stuck',
  asking: 'needs an answer',
  idle: 'idle',
  failed: 'failed',
  stopped: 'stopped',
}

// A running session with no activity for this long is stuck.
export const STUCK_MS = 15 * 60_000

export type Since = '1h' | 'today' | '7d' | '30d'
export const SINCE: readonly { id: Since; label: string }[] = [
  { id: '1h', label: 'Last hour' },
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
]

export interface SessionFilter {
  area?: string
  work?: string
  state?: SessionState
  since?: Since
}

// What the address holds, as a filter: values it does not know are dropped.
export function filterOf(f: { area?: string; work?: string; state?: string; since?: string }): SessionFilter {
  const out: SessionFilter = {}
  if (f.area) out.area = f.area
  if (f.work) out.work = f.work
  if (f.state && (SESSION_STATES as readonly string[]).includes(f.state)) out.state = f.state as SessionState
  if (f.since && SINCE.some((s) => s.id === f.since)) out.since = f.since as Since
  return out
}

export type LinePart = 'area' | 'work' | 'helper' | 'subagent'

export interface SessionLine {
  // The row's key: the session's id, or `<session>~<sub-agent>`.
  key: string
  // The session the row opens (a sub-agent's is the session that runs it).
  session: string
  sub: string | null
  title: string
  part: LinePart
  work: string | null
  area: string | null
  state: SessionState
  line: string
  started: number
  // Its last activity; a running row's is `now`.
  last: number
  // When it last ran, for "ran": null while it runs.
  ended: number | null
  depth: number
  parent: string | null
  // The top-level row it sits under (itself at depth 0).
  root: string
  // Rows nested under it, at any depth.
  nested: number
  // False for a row shown only because a row under it matched the filter.
  match: boolean
}

const live = (s: SessionRow) => s.status === 'running' || s.status === 'starting'

// `asked`: the session has an ask of the organization open (Needs you). It
// waits on the answer only once its turn is over, so it reads as asking then.
export function stateOf(s: SessionRow, now: number, asked = false): SessionState {
  if (s.closedAt) return 'stopped'
  if (s.asks.some((a) => a.status === 'open') || s.status === 'waiting') return 'asking'
  const running = live(s) || s.subagents.some((a) => a.status === 'running')
  if (running) return now - (ms(s.lastActiveAt) ?? now) > STUCK_MS ? 'stuck' : 'running'
  if (s.lastTurn?.status === 'failed') return 'failed'
  if (s.lastTurn?.status === 'cancelled') return 'stopped'
  return asked ? 'asking' : 'idle'
}

// The line of each session's oldest open ask of the organization.
export function orgAsks(rows: AreaRows): Map<string, string> {
  const out = new Map<string, string>()
  const open = [...rows.ask.values()].filter((a) => a.state === 'open' && a.sessionId).sort((a, b) => (a.openedAt < b.openedAt ? -1 : 1))
  for (const a of open) if (!out.has(a.sessionId)) out.set(a.sessionId, a.line)
  return out
}

const firstLine = (t: string | null | undefined) => (t ?? '').split('\n').find((l) => l.trim())?.trim() ?? ''

function lineOf(s: SessionRow, state: SessionState, doing: string | undefined, asked?: string): string {
  if (state === 'asking') {
    const ask = s.asks.find((a) => a.status === 'open')
    if (ask) return sessionAskLine(ask)
    if (asked) return asked
  }
  if (state === 'failed') return s.lastTurn?.error?.message ?? 'The turn failed'
  if ((state === 'running' || state === 'stuck') && doing) return doing
  return firstLine(s.lastText) || firstLine(s.lastExchange?.reply) || firstLine(s.lastExchange?.input) || ''
}

export function sessionTitle(rows: AreaRows, s: SessionRow): string {
  if (s.part === 'area') {
    const area = [...rows.area.values()].find((a) => a.sessionId === s.id)
    return `${area?.name ?? s.title ?? 'An area'}, the area itself`
  }
  if (s.title?.trim()) return s.title.trim()
  return s.workId ? workTitle(rows.work.get(s.workId)) : 'Untitled session'
}

// Every session as a line, each tree in place: a top-level session, then
// what is nested under it. Trees are newest first, by their last activity.
export function sessionLines(rows: AreaRows, ix: Index, now: number, doing: Readonly<Record<string, string>> = {}): SessionLine[] {
  const all = [...rows.session.values()]
  const byParent = ix.sessionsByParent
  const out: SessionLine[] = []
  const asked = orgAsks(rows)

  const subLine = (s: SessionRow, a: Subagent, depth: number, parent: string, root: string, area: string | null): SessionLine => ({
    key: `${s.id}~${a.id}`,
    session: s.id,
    sub: a.id,
    title: a.name,
    part: 'subagent',
    work: s.workId ?? null,
    area,
    state: 'running',
    line: a.activity ?? `${a.toolCalls} steps so far`,
    started: ms(a.createdAt) ?? now,
    last: now,
    ended: null,
    depth,
    parent,
    root,
    nested: 0,
    match: true,
  })

  // The tree under `s`, pushed in place; its row's `nested` is filled after.
  const walk = (s: SessionRow, depth: number, parent: string | null, root: string, seen: Set<string>) => {
    if (seen.has(s.id)) return
    seen.add(s.id)
    const state = stateOf(s, now, asked.has(s.id))
    const area = ix.areaOfSession.get(s.id) ?? null
    const running = state === 'running' || state === 'stuck' || state === 'asking'
    const last = state === 'running' ? now : (ms(s.lastActiveAt) ?? now)
    const at = out.length
    out.push({
      key: s.id,
      session: s.id,
      sub: null,
      title: sessionTitle(rows, s),
      part: s.part ?? (s.parentSession ? 'helper' : s.workId ? 'work' : 'area'),
      work: s.workId ?? null,
      area,
      state,
      line: lineOf(s, state, doing[s.id], asked.get(s.id)),
      started: ms(s.createdAt) ?? now,
      last,
      ended: running ? null : (ms(s.closedAt) ?? ms(s.lastTurn?.endedAt) ?? ms(s.lastActiveAt)),
      depth,
      parent,
      root,
      nested: 0,
      match: true,
    })
    const kids = [...(byParent.get(s.id) ?? [])].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
    for (const k of kids) walk(k, depth + 1, s.id, root, seen)
    for (const a of s.subagents) if (a.status === 'running') out.push(subLine(s, a, depth + 1, s.id, root, area))
    out[at].nested = out.length - at - 1
  }

  // A tree's place: its newest activity anywhere in it.
  const newest = (s: SessionRow, seen = new Set<string>()): number => {
    if (seen.has(s.id)) return 0
    seen.add(s.id)
    const own = stateOf(s, now) === 'running' ? now : (ms(s.lastActiveAt) ?? 0)
    return Math.max(own, ...(byParent.get(s.id) ?? []).map((k) => newest(k, seen)))
  }
  const tops = all.filter((s) => !s.parentSession || !rows.session.has(s.parentSession))
  const placed = tops.map((s) => ({ s, at: newest(s) })).sort((a, b) => b.at - a.at || (a.s.id < b.s.id ? -1 : 1))
  const seen = new Set<string>()
  for (const { s } of placed) walk(s, 0, null, s.id, seen)
  return out
}

const sinceStart = (since: Since, now: number): number => {
  if (since === '1h') return now - 3_600_000
  if (since === 'today') return new Date(now).setHours(0, 0, 0, 0)
  return now - (since === '7d' ? 7 : 30) * 86_400_000
}

// The lines a filter keeps: those that match, and the rows above each, shown
// for where it sits (`match: false`).
export function filterLines(lines: readonly SessionLine[], f: SessionFilter, now: number): SessionLine[] {
  const from = f.since ? sinceStart(f.since, now) : null
  const hit = (l: SessionLine) =>
    (!f.area || l.area === f.area) &&
    (!f.work || l.work === f.work) &&
    (!f.state || l.state === f.state) &&
    (from === null || l.last >= from)
  if (!f.area && !f.work && !f.state && from === null) return lines as SessionLine[]
  const byKey = new Map(lines.map((l) => [l.key, l]))
  const keep = new Map<string, boolean>()
  for (const l of lines) {
    if (!hit(l)) continue
    keep.set(l.key, true)
    for (let p = l.parent; p && !keep.has(p); p = byKey.get(p)?.parent ?? null) keep.set(p, false)
  }
  return lines.filter((l) => keep.has(l.key)).map((l) => (keep.get(l.key) ? l : { ...l, match: false }))
}

export interface SessionCounts {
  state: Record<SessionState, number>
  sessions: number
  helpers: number
  subagents: number
}

// What the lines shown hold, rows shown only for context left out.
export function countLines(lines: readonly SessionLine[]): SessionCounts {
  const state = { running: 0, stuck: 0, asking: 0, idle: 0, failed: 0, stopped: 0 }
  let sessions = 0
  let helpers = 0
  let subagents = 0
  for (const l of lines) {
    if (!l.match) continue
    state[l.state]++
    if (l.part === 'subagent') subagents++
    else if (l.part === 'helper') helpers++
    else sessions++
  }
  return { state, sessions, helpers, subagents }
}

// "5 running · 1 stuck · 2 need an answer": the states that have any, in order.
export function summaryOf(c: SessionCounts): string {
  const parts: string[] = []
  for (const s of SESSION_STATES) {
    const n = c.state[s]
    if (!n) continue
    parts.push(s === 'asking' ? `${n} ${n === 1 ? 'needs' : 'need'} an answer` : `${n} ${STATE_WORD[s]}`)
  }
  return parts.join(' · ')
}

export interface DayGroup {
  // Whole days back: 0 today.
  days: number
  label: string
  lines: SessionLine[]
}

const LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function dayLabel(t: number, now: number): string {
  const days = daysAgo(t, now)
  const d = new Date(t)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return `${LONG[d.getDay()]} ${d.getDate()} ${MONTH[d.getMonth()]}`
  return `${d.getDate()} ${MONTH[d.getMonth()]}`
}

// The trees grouped by the day of their newest activity.
export function groupByDay(lines: readonly SessionLine[], now: number): DayGroup[] {
  const out: DayGroup[] = []
  const rootAt = new Map<string, number>()
  for (const l of lines) rootAt.set(l.root, Math.max(rootAt.get(l.root) ?? 0, l.last))
  for (const l of lines) {
    const at = rootAt.get(l.root) ?? l.last
    const days = Math.max(0, daysAgo(at, now))
    let g = out[out.length - 1]
    if (!g || g.days !== days) out.push((g = { days, label: dayLabel(at, now), lines: [] }))
    g.lines.push(l)
  }
  return out
}

// "14:02" today, "Tue 10:30" this week, else "3 Dec".
export function startedText(t: number, now: number): string {
  const days = daysAgo(t, now)
  const d = new Date(t)
  if (days <= 0) return clock(t)
  if (days < 7) return `${SHORT[d.getDay()]} ${clock(t)}`
  return `${d.getDate()} ${MONTH[d.getMonth()]}`
}

// How long it ran: "42s", "4m 08s", "24m", "2h 14m", "3d 4h".
export function ranText(l: Pick<SessionLine, 'started' | 'ended'>, now: number): string {
  const s = Math.max(0, Math.floor(((l.ended ?? now) - l.started) / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  if (s < 60) return `${s}s`
  // Seconds count while they matter: under ten minutes.
  if (s < 600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`
}
