import type {
  AreaRow,
  AskRow,
  NotesRow,
  OpRow,
  PrefRow,
  ResultRow,
  Row,
  SeenRow,
  SessionRow,
  WorkRow,
} from '@opencomputer/sdk/computer'

// The feed rows the view of areas and work holds (design 025 section 8.12.4):
// one map per kind, replaced (never mutated) when a row of that kind changes,
// so a view can compare maps by identity.

export interface AreaRows {
  area: ReadonlyMap<string, AreaRow>
  work: ReadonlyMap<string, WorkRow>
  ask: ReadonlyMap<string, AskRow>
  seen: ReadonlyMap<string, SeenRow>
  notes: ReadonlyMap<string, NotesRow>
  session: ReadonlyMap<string, SessionRow>
  result: ReadonlyMap<string, ResultRow>
  op: ReadonlyMap<string, OpRow>
  pref: ReadonlyMap<string, PrefRow>
}

export type AreaKind = keyof AreaRows
const KINDS: readonly AreaKind[] = ['area', 'work', 'ask', 'seen', 'notes', 'session', 'result', 'op', 'pref']
// The feed kinds a live source asks for.
export const AREA_KINDS = KINDS

export const emptyAreaRows = (): AreaRows => ({
  area: new Map(),
  work: new Map(),
  ask: new Map(),
  seen: new Map(),
  notes: new Map(),
  session: new Map(),
  result: new Map(),
  op: new Map(),
  pref: new Map(),
})

// A change to the rows: rows put, and rows gone (`kind:id`).
export interface Delta {
  put?: readonly Row[]
  gone?: readonly { kind: string; id: string }[]
}

// The rows after a delta. A kind this view does not hold is skipped; a row
// older than the one held is skipped (the feed's rule: the higher version wins).
export function applyDelta(rows: AreaRows, delta: Delta): AreaRows {
  const next: Partial<Record<AreaKind, Map<string, unknown>>> = {}
  let touched = false
  const map = (kind: AreaKind) => {
    touched = true
    return (next[kind] ??= new Map(rows[kind] as ReadonlyMap<string, unknown>))
  }
  for (const row of delta.put ?? []) {
    if (!KINDS.includes(row.kind as AreaKind)) continue
    const kind = row.kind as AreaKind
    const held = (next[kind] ?? rows[kind]).get(row.id) as Row | undefined
    if (held && held.version > row.version) continue
    map(kind).set(row.id, row)
  }
  for (const g of delta.gone ?? []) {
    if (!KINDS.includes(g.kind as AreaKind)) continue
    const kind = g.kind as AreaKind
    if ((next[kind] ?? rows[kind]).has(g.id)) map(kind).delete(g.id)
  }
  return touched ? ({ ...rows, ...next } as AreaRows) : rows
}

// ---- the indexes every view reads, built once per `AreaRows` identity ----

export interface Index {
  workByArea: ReadonlyMap<string, WorkRow[]>
  sessionsByWork: ReadonlyMap<string, SessionRow[]>
  sessionsByParent: ReadonlyMap<string, SessionRow[]>
  asksByWork: ReadonlyMap<string, AskRow[]>
  asksByArea: ReadonlyMap<string, AskRow[]>
  resultsBySession: ReadonlyMap<string, ResultRow[]>
  // Keyed `<session>/<turn>`.
  opsByCause: ReadonlyMap<string, OpRow[]>
  // The viewer's `seen` rows, by subject.
  seenBySubject: ReadonlyMap<string, SeenRow>
  // The area a session belongs to: its work's, or the area whose session it is.
  areaOfSession: ReadonlyMap<string, string>
}

const push = <V,>(m: Map<string, V[]>, k: string, v: V) => {
  const list = m.get(k)
  if (list) list.push(v)
  else m.set(k, [v])
}

export const causeKey = (session: string, turn: string) => `${session}/${turn}`

export function buildIndex(rows: AreaRows, me: string): Index {
  const workByArea = new Map<string, WorkRow[]>()
  const sessionsByWork = new Map<string, SessionRow[]>()
  const sessionsByParent = new Map<string, SessionRow[]>()
  const asksByWork = new Map<string, AskRow[]>()
  const asksByArea = new Map<string, AskRow[]>()
  const resultsBySession = new Map<string, ResultRow[]>()
  const opsByCause = new Map<string, OpRow[]>()
  const seenBySubject = new Map<string, SeenRow>()
  const areaOfSession = new Map<string, string>()
  for (const w of rows.work.values()) push(workByArea, w.areaId, w)
  for (const list of workByArea.values()) list.sort((a, b) => a.position - b.position || (a.createdAt < b.createdAt ? 1 : -1))
  for (const a of rows.area.values()) if (a.sessionId) areaOfSession.set(a.sessionId, a.id)
  for (const s of rows.session.values()) {
    if (s.workId) {
      push(sessionsByWork, s.workId, s)
      const w = rows.work.get(s.workId)
      if (w) areaOfSession.set(s.id, w.areaId)
    }
    if (s.parentSession) push(sessionsByParent, s.parentSession, s)
  }
  // A helper of an area's session belongs to that area.
  for (const s of rows.session.values()) {
    if (areaOfSession.has(s.id) || !s.parentSession) continue
    const area = areaOfSession.get(s.parentSession)
    if (area) areaOfSession.set(s.id, area)
  }
  for (const a of rows.ask.values()) {
    if (a.workId) push(asksByWork, a.workId, a)
    const area = a.areaId ?? (a.workId ? rows.work.get(a.workId)?.areaId : undefined)
    if (area) push(asksByArea, area, a)
  }
  for (const r of rows.result.values()) push(resultsBySession, r.sessionId, r)
  for (const o of rows.op.values()) if (o.cause) push(opsByCause, causeKey(o.cause.session, o.cause.turn), o)
  for (const list of opsByCause.values()) list.sort((a, b) => a.at - b.at)
  for (const s of rows.seen.values()) if (s.member === me) seenBySubject.set(s.subject, s)
  return { workByArea, sessionsByWork, sessionsByParent, asksByWork, asksByArea, resultsBySession, opsByCause, seenBySubject, areaOfSession }
}

// ---- rows made on this device, drawn before the feed's arrive ----

const iso = (t: number): string => new Date(t).toISOString()

// A session's row as it is the moment it is started here.
export function newSessionRow(a: {
  id: string
  title: string
  owner: { id: string; name: string }
  at: number
  workId?: string | null
  parentSession?: string | null
  part?: SessionRow['part']
  model?: string | null
  mode?: string | null
}): SessionRow {
  return {
    kind: 'session',
    id: a.id,
    version: 0,
    title: a.title,
    status: 'idle',
    archived: false,
    owner: { id: a.owner.id, name: a.owner.name, email: null },
    origin: { type: 'web', client: null, slack: null },
    settings: { model: a.model ?? null, effort: null, mode: a.mode ?? 'default', speed: null },
    metadata: {},
    activeTurnId: null,
    queued: [],
    asks: [],
    subagents: [],
    lastTurn: null,
    lastText: null,
    context: { usedTokens: null, windowTokens: null },
    lastSeq: 0,
    logEpoch: 0,
    epochStartSeq: 0,
    createdAt: iso(a.at),
    lastActiveAt: iso(a.at),
    syncedAt: null,
    urls: { dashboard: null },
    titleBy: null,
    agentTitle: null,
    lastAgentSeq: 0,
    blocked: false,
    inbox: [],
    machine: 'none',
    role: null,
    workId: a.workId ?? null,
    parentSession: a.parentSession ?? null,
    closedAt: null,
    part: a.part ?? (a.workId ? 'work' : a.parentSession ? 'helper' : 'area'),
    lastExchange: null,
  }
}

// A piece of work as it is the moment it is started here.
export function newWorkRow(a: { id: string; areaId: string; sessionId: string; title: string | null; by: string; at: number; position: number }): WorkRow {
  const row: Omit<WorkRow, 'measureDone' | 'measureOf' | 'phase'> = {
    kind: 'work',
    id: a.id,
    version: 0,
    areaId: a.areaId,
    placedBy: a.by,
    sessionId: a.sessionId,
    title: a.title,
    titleBy: null,
    aim: null,
    stands: null,
    next: null,
    hearNextAt: null,
    waitAt: null,
    wait: null,
    stateAt: iso(a.at),
    finishedAt: null,
    finishLine: null,
    finishResult: null,
    endedAt: null,
    endedAs: null,
    keep: false,
    lapsedAt: null,
    position: a.position,
    createdAt: iso(a.at),
    createdBy: a.by,
  }
  return row
}
