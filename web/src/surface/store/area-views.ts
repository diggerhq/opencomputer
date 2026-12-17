import {
  workState,
  type AreaRow,
  type Ask,
  type AskAnswer,
  type AskRow,
  type OpRow,
  type ResultRow,
  type SessionRow,
  type WorkRow,
  type WorkState,
} from '@opencomputer/sdk/computer'
import type { AreaRows, Index } from './area-rows'
import { clock, ms, short } from './times'

// What the screens of areas and work read (design 025 section 8.12.4). Every
// function here is pure: rows, the viewer and a time in, a view out. The state
// of a piece of work is `workState()` of the SDK, never a rule of this file.

export type Mark = 'yours' | 'working' | 'asleep' | 'finished' | null

// An answer to an Org ask the client still holds (the ten-second undo).
export interface Held {
  answer: AskAnswer
  // The button's words, or the typed line: what the folded row shows.
  label: string
  // When it is sent, in milliseconds.
  until: number
}

export type NeedItem =
  | { from: 'org'; ask: AskRow; held: Held | null }
  | { from: 'session'; session: SessionRow; ask: Ask }

export interface WorkView {
  work: WorkRow
  state: WorkState
  lapsed: boolean
  mark: Mark
  // Null only while the session's row has not arrived.
  session: SessionRow | null
  // Null: the viewer cannot see the area.
  area: AreaRow | null
  needs: NeedItem[]
  suggested: AskRow[]
  made: ResultRow[]
  lookAt: ResultRow | null
  sessions: { total: number; running: number }
  changed: boolean
  // The right edge's words; null where a button stands there (finished work).
  right: string | null
  late: boolean
}

export interface AreaView {
  area: AreaRow
  // Null: the area has not been used yet.
  session: SessionRow | null
  needs: NeedItem[]
  work: WorkView[]
  suggested: AskRow[]
  made: ResultRow[]
  // The ids of `made` the person has not seen.
  unseen: ReadonlySet<string>
  // Every result of the area, for "all n".
  madeTotal: number
  foot: { done: number; lapsed: number; decided: number; sessions: { running: number; total: number } }
  // `at`: the visit the counts are since.
  since: { at: number; finished: number; made: number; asked: number; decided: number } | null
  counts: { needs: number; changed: number }
  live: boolean
}

export type Decided = { kind: 'op'; op: OpRow } | { kind: 'default'; ask: AskRow }

export interface NeedsView {
  needs: NeedItem[]
  count: number
  finished: WorkView[]
  decided: Decided[]
  earlier: AskRow[]
}

export const WEEK_MS = 7 * 86_400_000

export interface Viewer {
  me: string
  now: number
  held: Readonly<Record<string, Held>>
}

const running = (s: SessionRow) => s.status === 'running' || s.status === 'starting' || s.subagents.length > 0

const openForMe = (a: AskRow, me: string) => a.state === 'open' && !a.quiet && a.forMember === me

// The harness asks a session holds open: an approval, a plan, a secret.
const sessionAsks = (s: SessionRow): NeedItem[] =>
  s.asks.filter((a) => a.status === 'open').map((ask) => ({ from: 'session' as const, session: s, ask }))

export const needKey = (n: NeedItem): string => n.ask.id
const needAt = (n: NeedItem): number => (n.from === 'org' ? (ms(n.ask.openedAt) ?? 0) : (ms(n.ask.createdAt) ?? 0))
const needWork = (n: NeedItem, rows: AreaRows): string | null =>
  n.from === 'org' ? n.ask.workId : (rows.session.get(n.session.id)?.workId ?? null)

// The order of 5.4: asks that hold a running turn first, then oldest first;
// asks of one work sit together, at the place of that work's oldest.
export function orderNeeds(items: NeedItem[], rows: AreaRows): NeedItem[] {
  const oldest = new Map<string, number>()
  const group = (n: NeedItem) => needWork(n, rows) ?? `:${needKey(n)}`
  for (const n of items) {
    const g = group(n)
    oldest.set(g, Math.min(oldest.get(g) ?? Infinity, needAt(n)))
  }
  const holds = (n: NeedItem) => (n.from === 'session' ? 0 : 1)
  return [...items].sort(
    (a, b) =>
      holds(a) - holds(b) ||
      (oldest.get(group(a)) ?? 0) - (oldest.get(group(b)) ?? 0) ||
      (group(a) < group(b) ? -1 : group(a) > group(b) ? 1 : 0) ||
      needAt(a) - needAt(b),
  )
}

// A result's last change.
const resultAt = (r: ResultRow): number => Math.max(ms(r.createdAt) ?? 0, r.stateAt ?? 0)

export function workView(rows: AreaRows, ix: Index, v: Viewer, work: WorkRow): WorkView {
  const sessions = ix.sessionsByWork.get(work.id) ?? []
  const session = rows.session.get(work.sessionId) ?? null
  const asks = ix.asksByWork.get(work.id) ?? []
  const needs: NeedItem[] = orderNeeds(
    [
      ...asks.filter((a) => openForMe(a, v.me)).map((ask) => ({ from: 'org' as const, ask, held: v.held[ask.id] ?? null })),
      ...sessions.flatMap(sessionAsks),
    ],
    rows,
  )
  const waitingOnMe = needs.filter((n) => n.from === 'session' || !n.held).length
  const hearNextAt = ms(work.hearNextAt)
  const state = workState({
    endedAt: ms(work.endedAt),
    finishedAt: ms(work.finishedAt),
    asksForMe: waitingOnMe,
    running: sessions.some(running),
    waiting: work.wait !== null,
    hearNextAt,
    now: v.now,
  })
  const mark: Mark = state === 'finished' || state === 'yours' || state === 'working' || state === 'asleep' ? state : null
  const made = sessions
    .flatMap((s) => ix.resultsBySession.get(s.id) ?? [])
    .sort((a, b) => resultAt(b) - resultAt(a))
  const suggested = asks
    .filter((a) => a.state === 'open' && a.quiet && a.forMember === v.me)
    .sort((a, b) => (a.openedAt < b.openedAt ? 1 : -1))

  // Changed since the person looked: later than the work's own `seen.at` and
  // than the area's `seen.prevAt`. With no visit to compare against, nothing is tinted.
  const lastChange = Math.max(
    ms(work.stateAt) ?? 0,
    ms(work.finishedAt) ?? 0,
    ...made.map(resultAt),
    ...asks.filter((a) => a.state === 'open').map((a) => ms(a.openedAt) ?? 0),
  )
  const seenWork = ms(ix.seenBySubject.get(work.id)?.at)
  const prevAt = ms(ix.seenBySubject.get(work.areaId)?.prevAt)
  const changed = prevAt !== null && lastChange > prevAt && lastChange > (seenWork ?? 0)

  // The right edge of 5.2.
  let right: string | null = null
  let late = false
  if (state === 'yours') {
    const due = needs.map((n) => (n.from === 'org' && !n.held ? ms(n.ask.dueAt) : null)).find((t) => t !== null)
    right = due ? short(due, v.now) : null
  } else if (state === 'working') {
    if (hearNextAt !== null && hearNextAt < v.now) {
      late = true
      right = `late · said ${short(hearNextAt, v.now)}`
    } else right = hearNextAt !== null ? short(hearNextAt, v.now) : null
  } else if (state === 'asleep') {
    const wake = ms(work.waitAt) ?? ms(work.wait?.at)
    right = wake !== null ? short(wake, v.now) : null
  } else if (state === 'quiet') {
    late = true
    right = hearNextAt !== null ? `quiet since ${short(hearNextAt, v.now)}` : 'quiet'
  } else if (state === 'resting' || state === 'ended') {
    const t = ms(work.endedAt) ?? ms(work.stateAt) ?? ms(work.createdAt)
    right = t !== null ? (state === 'ended' ? short(t, v.now) : `last changed ${lastChanged(t, v.now)}`) : null
  }

  return {
    work,
    state,
    lapsed: work.lapsedAt !== null && work.endedAt === null,
    mark,
    session,
    area: rows.area.get(work.areaId) ?? null,
    needs,
    suggested,
    made,
    lookAt: work.finishResult ? (rows.result.get(work.finishResult) ?? null) : null,
    sessions: { total: sessions.length, running: sessions.filter(running).length },
    changed,
    right,
    late,
  }
}

const lastChanged = (t: number, now: number) => {
  const s = short(t, now)
  return /^\d\d:\d\d$/.test(s) ? `at ${s}` : s
}

// An entry under "Decided without asking": an agent's change no person's
// line caused, or an ask closed by its timed default, of the last seven days.
export function decidedOf(rows: AreaRows, v: Viewer, area?: string): Decided[] {
  const out: { at: number; d: Decided }[] = []
  for (const op of rows.op.values()) {
    if (!op.unasked || op.undoneBy) continue
    if (v.now - op.at > WEEK_MS) continue
    const inArea = op.areaId ?? (op.workId ? rows.work.get(op.workId)?.areaId : undefined)
    if (area && inArea !== area) continue
    out.push({ at: op.at, d: { kind: 'op', op } })
  }
  for (const ask of rows.ask.values()) {
    if (ask.state !== 'defaulted' || ask.forMember !== v.me) continue
    const at = ms(ask.closedAt) ?? 0
    if (v.now - at > WEEK_MS) continue
    const inArea = ask.areaId ?? (ask.workId ? rows.work.get(ask.workId)?.areaId : undefined)
    if (area && inArea !== area) continue
    out.push({ at, d: { kind: 'default', ask } })
  }
  return out.sort((a, b) => b.at - a.at).map((x) => x.d)
}

export const decidedAt = (d: Decided): number => (d.kind === 'op' ? d.op.at : (ms(d.ask.closedAt) ?? 0))

export function areaView(rows: AreaRows, ix: Index, v: Viewer, area: AreaRow, works?: ReadonlyMap<string, WorkView>): AreaView {
  const all = ix.workByArea.get(area.id) ?? []
  const view = (w: WorkRow) => works?.get(w.id) ?? workView(rows, ix, v, w)
  const open = all.filter((w) => w.endedAt === null && w.lapsedAt === null).map(view)
  const session = area.sessionId ? (rows.session.get(area.sessionId) ?? null) : null
  const asks = ix.asksByArea.get(area.id) ?? []

  const needs = orderNeeds(
    [
      ...asks.filter((a) => openForMe(a, v.me)).map((ask) => ({ from: 'org' as const, ask, held: v.held[ask.id] ?? null })),
      ...open.flatMap((w) => w.needs.filter((n) => n.from === 'session')),
      ...(session ? sessionAsks(session) : []),
    ],
    rows,
  )
  const suggested = asks
    .filter((a) => a.state === 'open' && a.quiet && a.areaId === area.id && a.forMember === v.me)
    .sort((a, b) => (a.openedAt < b.openedAt ? 1 : -1))

  // Every session of the area: its own, its work's, and their helpers.
  const sessions = [...rows.session.values()].filter((s) => ix.areaOfSession.get(s.id) === area.id)
  const results = sessions.flatMap((s) => ix.resultsBySession.get(s.id) ?? []).sort((a, b) => resultAt(b) - resultAt(a))
  const unseen = new Set<string>()
  const areaSeen = ix.seenBySubject.get(area.id)
  for (const r of results) {
    const work = rows.session.get(r.sessionId)?.workId
    // A result is unseen when it changed after its work's `seen.at`; one of
    // the area's own session, after the visit before this one.
    // With no visit to compare against, nothing is marked.
    const base = (work ? ms(ix.seenBySubject.get(work)?.at) : null) ?? ms(areaSeen?.prevAt)
    if (base !== null && resultAt(r) > base) unseen.add(r.id)
  }
  const made = results.filter((r) => unseen.has(r.id) || v.now - resultAt(r) <= WEEK_MS)

  const decided = decidedOf(rows, v, area.id)
  const prevAt = ms(areaSeen?.prevAt)
  let since: AreaView['since'] = null
  if (prevAt !== null) {
    const s = {
      at: prevAt,
      finished: open.filter((w) => (ms(w.work.finishedAt) ?? 0) > prevAt).length,
      made: results.filter((r) => (ms(r.createdAt) ?? 0) > prevAt).length,
      asked: needs.filter((n) => (n.from === 'session' || !n.held) && needAtOf(n) > prevAt).length,
      decided: decided.filter((d) => decidedAt(d) > prevAt).length,
    }
    if (s.finished + s.made + s.asked + s.decided > 0) since = s
  }

  return {
    area,
    session,
    needs,
    work: open,
    suggested,
    made,
    unseen,
    madeTotal: results.length,
    foot: {
      done: all.filter((w) => w.endedAt !== null).length,
      lapsed: all.filter((w) => w.endedAt === null && w.lapsedAt !== null).length,
      decided: decided.length,
      sessions: { running: sessions.filter(running).length, total: sessions.length },
    },
    since,
    counts: {
      needs: needs.filter((n) => n.from === 'session' || !n.held).length,
      changed: open.filter((w) => w.changed).length,
    },
    live: sessions.some(running),
  }
}

const needAtOf = needAt

// "Needs you", across areas (5.4).
export function needsView(rows: AreaRows, _ix: Index, v: Viewer, works: ReadonlyMap<string, WorkView>): NeedsView {
  const items: NeedItem[] = []
  for (const ask of rows.ask.values()) if (openForMe(ask, v.me)) items.push({ from: 'org', ask, held: v.held[ask.id] ?? null })
  for (const s of rows.session.values()) items.push(...sessionAsks(s))
  const needs = orderNeeds(items, rows)
  const earlier = [...rows.ask.values()]
    .filter(
      (a) =>
        a.forMember === v.me &&
        (a.state === 'answered' || a.state === 'withdrawn' || a.state === 'void') &&
        v.now - (ms(a.closedAt) ?? 0) <= WEEK_MS,
    )
    .sort((a, b) => ((a.closedAt ?? '') < (b.closedAt ?? '') ? 1 : -1))
  return {
    needs,
    count: needs.filter((n) => n.from === 'session' || !n.held).length,
    finished: [...works.values()]
      .filter((w) => w.state === 'finished' && !w.lapsed)
      .sort((a, b) => ((a.work.finishedAt ?? '') < (b.work.finishedAt ?? '') ? 1 : -1)),
    decided: decidedOf(rows, v),
    earlier,
  }
}

// ---- the words of rows the product writes ----

export const workTitle = (w: WorkRow | undefined | null): string => w?.title?.trim() || 'Untitled work'

// A work row's line, by state (the table in 5.2).
export function workLine(w: WorkView): string {
  const { work, state } = w
  if (state === 'finished') return work.finishLine ?? 'Finished'
  if (state === 'yours') {
    const n = w.needs.find((x) => x.from === 'session' || !x.held)
    if (n?.from === 'org') return n.ask.line
    if (n?.from === 'session') return sessionAskLine(n.ask)
  }
  if (state === 'asleep') return `asleep · ${work.wait?.line ?? 'waiting'}`
  if (state === 'ended') return work.finishLine ?? work.stands ?? (work.endedAs === 'dropped' ? 'Dropped' : 'Done')
  return work.stands ?? work.aim ?? ''
}

// Progress, while working: "3 of 10", or "working it out".
export function workProgress(w: WorkView): { done: number; of: number } | 'working_out' | null {
  if (w.state !== 'working' && w.state !== 'quiet') return null
  const { measureDone: done, measureOf: of, phase } = w.work
  if (done !== null && of !== null && of > 0) return { done, of }
  return phase === 'working_out' ? 'working_out' : null
}

// The text name of each mark, and of the two states without one.
export const STATE_LABEL: Record<WorkState, string> = {
  finished: 'finished',
  yours: 'needs you',
  working: 'working',
  asleep: 'asleep',
  quiet: 'quiet',
  resting: 'resting',
  ended: 'ended',
}

export function sessionAskLine(ask: Ask): string {
  if (ask.kind === 'approval') return String(ask.approval?.title ?? ask.approval?.toolName ?? 'Asks to run a command')
  if (ask.kind === 'secret') return String(ask.secret?.title ?? 'Asks for a secret')
  const q = (ask.question?.questions as { text?: string; header?: string }[] | undefined)?.[0]
  return q?.text ?? q?.header ?? 'Asks a question'
}

// The buttons of an Org ask, the recommended one first (5.4). A product ask's
// labels are the product's, by cause.
const PRODUCT: Record<string, Record<string, string>> = {
  failed: { retry: 'Retry', leave: 'Leave', drop: 'Drop' },
  machine_gone: { retry: 'Retry', leave: 'Leave', drop: 'Drop' },
  quiet: { retry: 'Ask again', leave: 'Leave', drop: 'Drop' },
  stalled: { leave: 'Leave it running', stop: 'Stop' },
  turns_refused: { retry: 'Let it continue', stop: 'Stop', leave: 'Leave' },
}

export interface AskButton {
  id: string
  label: string
  detail?: string
  recommended: boolean
}

export function askButtons(ask: AskRow): AskButton[] {
  const labels = ask.source === 'product' && ask.cause ? PRODUCT[ask.cause] : undefined
  const list = ask.options.map((o) => ({
    id: o.id,
    label: labels?.[o.id] ?? o.label,
    detail: o.detail,
    recommended: o.id === ask.recommend,
  }))
  if (labels) {
    // The product's own order: the first never ends or stops anything.
    const order = Object.keys(labels)
    return list.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).map((b, i) => ({ ...b, recommended: i === 0 }))
  }
  return [...list.filter((b) => b.recommended), ...list.filter((b) => !b.recommended)]
}

// "left alone: …"
export function leftAlone(ask: AskRow, now: number): string {
  if (ask.source === 'product') return 'it stays as it is'
  if ('wait' in ask.ifLeft) return 'it waits'
  const choice = ask.ifLeft.choice
  const label = askButtons(ask).find((b) => b.id === choice)?.label ?? choice
  const at = ms(ask.dueAt ?? ask.ifLeft.at)
  return at === null ? label : `${label} at ${daytime(at, now)}`
}

const daytime = (t: number, now: number) => {
  const s = short(t, now)
  return /^\d\d:\d\d$/.test(s) || s.startsWith('tomorrow') ? s : `${s} ${clock(t)}`
}

// What a closed or held ask folds to.
export function askOutcome(ask: AskRow, held: Held | null): string {
  if (held) return held.label
  if (ask.state === 'answered' || ask.state === 'defaulted') {
    const c = ask.answer?.choice
    return (c && askButtons(ask).find((b) => b.id === c)?.label) ?? ask.answer?.text ?? 'Answered'
  }
  if (ask.state === 'withdrawn') return 'withdrawn'
  if (ask.state === 'void') return ask.voidReason ?? 'no longer needed'
  return ''
}

// One line for an op under "Decided without asking", and for the placing line.
export function opLine(op: OpRow, rows: AreaRows): string {
  const a = op.args as { title?: string; line?: string; areaId?: string; to?: string; name?: string }
  const title = `'${a.title ?? workTitle(op.workId ? rows.work.get(op.workId) : null)}'`
  const name = String(op.name)
  if (name === 'work.start') return `started ${title}`
  if (name === 'work.move') return `moved ${title} to ${rows.area.get(a.areaId ?? a.to ?? '')?.name ?? 'another area'}`
  if (name === 'work.rename') return `renamed work to ${title}`
  if (name === 'work.decided') return a.line ?? 'decided'
  if (name === 'work.end') return `ended ${title}`
  if (name === 'session.tell') return `handed to ${title}`
  if (name === 'notes.save') return 'saved the notes'
  if (name === 'area.create') return `made the area ${a.name ?? ''}`.trim()
  return a.line ?? name
}
