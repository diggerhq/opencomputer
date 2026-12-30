import { plain } from '../ui/find-text'
import {
  derive,
  type Ask,
  type Bot,
  type NeedRow,
  type NoteRow,
  type ProposalRow,
  type ResultRow,
  type ScheduleRow,
  type ScheduleRun,
  type SessionRow,
} from '@opencomputer/sdk/computer'
import { plain as summaryText, parseSummary } from '../ui/summary'
import { headline } from './approval'
import { readRow, type Rows } from './rows'

// What the screen reads, derived from the rows by `derive` (design 026 3.2), the one derivation the
// list, home and `list_work` share. This file only names what derive says for the screen: a mark, a
// line, a thread's open needs. Every view is cached on the rows' identity, and a thread's view keeps
// its identity while nothing it shows changed, so a row re-renders only when it should.

export type Ix = derive.Index<SessionRow>

// The marks of design 026 4.5: needs you is a filled dot (amber; red when what needs you is a
// failure), working a ring, finished a tick.
export type Mark = 'needs' | 'failed' | 'working' | 'finished' | null

export interface ThreadView {
  id: string
  title: string
  state: derive.ThreadState
  mark: Mark
  // Something the person has not seen: the name is bold.
  unread: boolean
  // One line of where it is.
  line: string | null
  // What a thread that has not begun waits on (its machine starting), else null.
  waiting: string | null
  // Its running subagents; background ones keep it working after its turn ends.
  subagents: number
  // The thread it is listed under (one the rows hold), its top-level thread, and how deep it is.
  parent: string | null
  topId: string
  depth: number
  // A top-level thread with threads under it or results: listed under Things.
  thing: boolean
  // A top-level thread that starts from its own Doc and is told first (design 028): listed under Bots.
  bot: boolean
  // A track whose agent was gone when tracks became threads: it groups its threads and has no agent to answer.
  standIn: boolean
  // For a thing: "2 working · 1 needs you", over its open threads.
  under: string
  // A conversation with a published bot between its owner and another member: neither one's to end, name or delete.
  shared: boolean
  done: boolean
  outcome: string | null
  earlier: boolean
  keep: boolean
  position: number
  lastSeq: number
  results: ResultRow[]
  // The oldest open harness ask (a tool approval, its question tool).
  ask: Ask | null
  // Its open needs, oldest first.
  needs: NeedRow[]
  // Open proposals on it, and its own finish among them.
  proposals: ProposalRow[]
  finish: ProposalRow | null
  // Its notes the person has not read past.
  notes: NoteRow[]
  failure: string | null
  session: SessionRow
}

export interface ListView {
  bots: ThreadView[]
  // The threads the person pinned, open and at the top level, between Bots and Threads. Also in `things` or `loose`.
  pinned: ThreadView[]
  things: ThreadView[]
  loose: ThreadView[]
  earlier: ThreadView[]
  done: ThreadView[]
  // Threads under Earlier the server holds and this page has not read yet.
  earlierMore: number
  // The same, of Done.
  doneMore: number
  // How many rows Needs you has on home: the badge and the tab's dot.
  needsYou: number
}

export interface UnderView {
  open: ThreadView[]
  finished: ThreadView[]
  done: ThreadView[]
}

const MACHINE_LINE: Record<string, string> = {
  provisioning: 'Setting up your computer: the first start takes a few minutes',
  waking: 'Waking your computer',
  failed: 'Your computer could not start',
  deleting: 'Your computer is being deleted',
}

// A thread that has not begun waits on its machine: say so while the machine is not up, or a
// brand-new organization's first message (minutes of provisioning) looks like nothing happening.
export function machineLine(rows: Rows, session: SessionRow): string | null {
  if (session.status !== 'starting' || session.lastSeq > 0) return null
  // An optimistic row does not know its machine yet; an organization has one.
  const machine = rows.machine.get(session.machine) ?? (rows.machine.size === 1 ? rows.machine.values().next().value : undefined)
  return machine ? (MACHINE_LINE[machine.state] ?? null) : null
}

export const firstLine = (s: string | null | undefined) => (s ? (s.split('\n').find((l) => l.trim()) ?? null) : null)

// The first line as it reads, without its markdown. The last text is a prefix of
// the message, so a link at its end may be cut before it closes.
export const readLine = (s: string | null | undefined) =>
  s ? (firstLine(plain(s.replace(/!?\[([^\]\n]*)\]\([^)\s]*$/, '$1')))?.trim() ?? null) : null

export const askLine = (ask: Ask): string => {
  if (ask.kind === 'approval') return headline(ask)
  if (ask.kind === 'question') {
    const qs = (ask.question?.questions ?? []) as { text?: string }[]
    return qs[0]?.text ?? 'Has a question'
  }
  return 'Needs a secret'
}

/** A thread's title, or what it is until it has one. */
export const nameOf = (s: SessionRow | undefined): string => s?.title || (s?.bot ? 'New bot' : 'New thread')

// What a bot looks after: the first paragraph of the summary it keeps.
export function looksAfter(s: SessionRow): string | null {
  const first = parseSummary(s.page?.summary ?? '').find((b) => b.kind === 'text')
  return first ? summaryText(first.text) : null
}

export function failureLine(s: SessionRow): string | null {
  if (derive.failed(s)) {
    const e = s.lastTurn?.error as { message?: string } | null | undefined
    return firstLine(e?.message) ?? 'The turn failed'
  }
  const refused = derive.refusedInput(s)
  return refused ? (refused.message ?? refused.error) : null
}

const NONE: never[] = []

const indexes = new WeakMap<Rows, Ix>()

export function ixOf(rows: Rows): Ix {
  let ix = indexes.get(rows)
  if (ix) return ix
  ix = derive.index<SessionRow>({
    threads: rows.session.values(),
    needs: rows.need.values(),
    notes: rows.note.values(),
    schedules: rows.schedule.values(),
    proposals: rows.proposal.values(),
    reads: rows.read.values(),
  })
  indexes.set(rows, ix)
  return ix
}

type Cache = { results: Map<string, ResultRow[]>; views: Map<string, ThreadView> }
const caches = new WeakMap<Rows, Map<string, Cache>>()
function cacheOf(rows: Rows, me: string): Cache {
  let byMe = caches.get(rows)
  if (!byMe) caches.set(rows, (byMe = new Map<string, Cache>()))
  let c = byMe.get(me)
  if (!c) {
    const results = new Map<string, ResultRow[]>()
    for (const r of rows.result.values()) {
      const l = results.get(r.sessionId)
      if (l) l.push(r)
      else results.set(r.sessionId, [r])
    }
    byMe.set(me, (c = { results, views: new Map() }))
  }
  return c
}

// The last view made of each thread: a new one equal to it field by field is the old one.
const last = new Map<string, ThreadView>()
const sameList = (a: unknown, b: unknown) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i])
function stable(v: ThreadView): ThreadView {
  const was = last.get(v.id)
  if (was) {
    let same = true
    for (const k of Object.keys(v) as (keyof ThreadView)[])
      if (was[k] !== v[k] && !sameList(was[k], v[k])) {
        same = false
        break
      }
    if (same) return was
  }
  last.set(v.id, v)
  return v
}

const RANK: Record<string, number> = { needs: 4, failed: 3, working: 2, finished: 1 }
const rank = (m: Mark) => (m ? RANK[m] : 0)

function markOf(ix: Ix, t: SessionRow, state: derive.ThreadState): Mark {
  if (state === 'needs_you')
    return derive.openNeeds(ix, t.id).length || derive.openAsks(t).length ? 'needs' : 'failed'
  if (state === 'finished') return 'finished'
  if (state === 'working') return 'working'
  return null
}

// A bot is unread by the caller's conversation with it alone (design 028 8.3): its own log is not theirs to read.
const unreadIn = (ix: Ix, me: string, s: SessionRow | null): boolean => !!s && (s.lastAgentSeq ?? 0) > derive.readSeq(ix, me, s.id)

/** The session a page talks in (design 028 8.3): a bot's is the caller's conversation with it, null until there is one; any other page's is its own. */
export function chatOf(rows: Rows, me: string, sid: string): string | null {
  const ix = ixOf(rows)
  return derive.isBot(ix, sid) ? (derive.conversationOf(ix, sid, me)?.id ?? null) : sid
}

/**
 * The thread the open page talks to and shows: a bot's page talks to the reader's conversation with it, every other
 * page to its own thread. The bot itself while its own turns are shown, or while the reader has no conversation yet.
 * What acts on "the open thread's conversation" (find, the box's keys, stop) asks here, never `loc.thread`.
 */
export function talkOf(s: { rows: Rows; me: string; loc: { thread: string | null }; own: string | null }): string | null {
  const sid = s.loc.thread
  if (!sid || s.own === sid) return sid
  return chatOf(s.rows, s.me, sid) ?? sid
}

/** The page a thread is read on: the caller's own conversation with a bot is on the bot's page, every other thread on its own. */
export function pageOf(rows: Rows, me: string, sid: string): string {
  const ix = ixOf(rows)
  const t = ix.threads.get(sid)
  return t?.parentSession && t.conversation === `user:${me}` && derive.isConversation(ix, sid) ? t.parentSession : sid
}

/**
 * The teammate's published bot whose conversation with the caller this is, else null: they are never sent a row of the
 * bot. Not a direct message in Slack: the bot's page shows their chat with it here, and that one is read on its own.
 */
export function theirBotOf(rows: Rows, me: string, sid: string): string | null {
  return rows.session.get(sid)?.conversation?.startsWith('slack:') ? null : withTheirs(rows, me, sid)
}

/** The same, wherever they talk. */
function withTheirs(rows: Rows, me: string, sid: string): string | null {
  const t = rows.session.get(sid)
  return t?.parentSession && t.owner.id !== me && !rows.session.has(t.parentSession) && derive.holderOf(ixOf(rows), t) === me ? t.parentSession : null
}

/** The caller's conversation with a teammate's bot, where the rows hold it. */
export function talkWithTheirs(rows: Rows, me: string, bot: string): SessionRow | null {
  for (const t of rows.session.values()) if (t.parentSession === bot && theirBotOf(rows, me, t.id)) return t
  return null
}

/** Whose conversation with the caller's bot this is, where it is another member's; else null. */
export function visitorOf(rows: Rows, me: string, sid: string): string | null {
  const t = rows.session.get(sid)
  const holder = t && derive.holderOf(ixOf(rows), t)
  return t && holder && holder !== me && holder !== t.owner.id ? holder : null
}

/** What a thread is called where it is named: a bot's conversation goes by the bot's name. */
export function nameIn(rows: Rows, sid: string): string {
  const s = rows.session.get(sid)
  return nameOf(s?.parentSession && derive.isConversation(ixOf(rows), sid) ? rows.session.get(s.parentSession) : s)
}

export function threadView(rows: Rows, me: string, sid: string): ThreadView | undefined {
  const c = cacheOf(rows, me)
  const hit = c.views.get(sid)
  if (hit) return hit
  const ix = ixOf(rows)
  const session = ix.threads.get(sid)
  if (!session) return undefined
  const state = derive.stateOf(ix, sid)
  const own = markOf(ix, session, state)
  const thing = derive.isThing(ix, sid)
  const bot = derive.isBot(ix, sid)
  // A thing's or a bot's mark is the strongest of its own and its open threads' (a finish below is in its line, not its mark).
  let mark = own
  let under = ''
  if (thing) under = derive.lineText(derive.lineUnder(ix, sid))
  if (thing || bot) {
    for (const d of derive.descendantsOf(ix, sid)) {
      const m = markOf(ix, d, derive.stateOf(ix, d.id))
      if (m !== 'finished' && rank(m) > rank(mark)) mark = m
    }
  }
  const needs = derive.openNeeds(ix, sid) as NeedRow[]
  const proposals = (ix.proposals.get(sid) ?? NONE) as ProposalRow[]
  const finish = derive.finish(ix, sid) as ProposalRow | null
  const notes = derive.unseenNotes(ix, me, sid) as NoteRow[]
  const ask = session.asks.find((a) => a.status === 'open') ?? null
  const waiting = machineLine(rows, session)
  const subagents = session.subagents?.length ?? 0
  const failure = failureLine(session)
  const parent = derive.ancestorsOf(ix, sid)[0]?.id ?? null
  const done = derive.isDone(session)
  const view = stable({
    id: sid,
    title: nameOf(session),
    state,
    mark,
    unread: unreadIn(ix, me, bot ? derive.conversationOf(ix, sid, me) : session),
    line: readLine(
      needs[0]?.what ??
      (ask ? askLine(ask) : null) ??
      failure ??
      (finish ? (finish.what ?? 'Finished') : null) ??
      notes[notes.length - 1]?.what ??
      waiting ??
      (subagents && session.status !== 'running' ? `${subagents} ${subagents === 1 ? 'subagent' : 'subagents'} running` : null) ??
      (bot ? looksAfter(session) : null) ??
      session.lastText,
    ),
    waiting,
    subagents,
    parent,
    topId: derive.topOf(ix, sid),
    depth: derive.depthOf(ix, sid),
    thing,
    bot,
    standIn: session.wasTrack != null && session.machine === '',
    under,
    shared: withTheirs(rows, me, sid) !== null || visitorOf(rows, me, sid) !== null,
    done,
    outcome: done ? (session.outcome ?? 'done') : null,
    earlier: state === 'earlier',
    keep: session.keep ?? false,
    position: session.position ?? 0,
    lastSeq: session.lastSeq,
    results: c.results.get(sid) ?? NONE,
    ask,
    needs,
    proposals,
    finish,
    notes,
    failure,
    session,
  })
  c.views.set(sid, view)
  return view
}

const views = (rows: Rows, me: string, list: readonly SessionRow[]) =>
  list.map((t) => threadView(rows, me, t.id)).filter((v): v is ThreadView => !!v)

/** Things and loose threads as one list, newest first: a new question starts at the top, not under every thing. */
export const threadsOf = (l: ListView): ThreadView[] =>
  [...l.things, ...l.loose].filter((t) => !l.pinned.includes(t)).sort((a, b) => b.position - a.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

/** The open top-level threads, in the list's order. */
export const openTops = (l: ListView): ThreadView[] => [...l.bots, ...l.pinned, ...threadsOf(l)]

/** The ids of the threads the person pinned (a `pref`, so on every device of theirs). */
export function pinsOf(rows: Rows, me: string): string[] {
  const v = readRow((id) => rows.pref.get(id), me, PINNED)?.value
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}
export const PINNED = 'pinned'

/** Nothing is listed: a person with no threads yet. */
export const emptyList = (l: ListView): boolean =>
  !openTops(l).length && !l.earlier.length && !l.done.length && !l.earlierMore && !l.doneMore

const lists = new WeakMap<Rows, { me: string; more: { earlier: number; done: number }; view: ListView }>()

// The list (design 026 4.1, 028 4.2): Bots, then Pinned, then things and loose threads together, then Earlier and Done, each in `position` order.
export function listView(rows: Rows, me: string, more: { earlier: number; done: number }): ListView {
  const hit = lists.get(rows)
  if (hit && hit.me === me && hit.more.earlier === more.earlier && hit.more.done === more.done) return hit.view
  const ix = ixOf(rows)
  const l = derive.listOf(ix, me)
  const things = views(rows, me, l.things)
  const loose = views(rows, me, l.loose)
  const pins = new Set(pinsOf(rows, me))
  const view: ListView = {
    bots: views(rows, me, l.bots),
    pinned: [...things, ...loose].filter((t) => pins.has(t.id)).sort((a, b) => b.position - a.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    things,
    loose,
    earlier: views(rows, me, l.earlier),
    done: views(rows, me, l.done),
    earlierMore: more.earlier,
    doneMore: more.done,
    needsYou: homeView(rows, me).needsYou.length,
  }
  lists.set(rows, { me, more, view })
  return view
}

/** A person's bots, newest activity first (theirs or a thread's under them), each published one next to the one it was published from. */
export function botsByActivity(rows: Rows, bots: readonly ThreadView[], about: Record<string, Bot>): ThreadView[] {
  const ix = ixOf(rows)
  const at = new Map(bots.map((t) => [t.id, [t.session, ...derive.descendantsOf(ix, t.id)].reduce((m, s) => (s.lastActiveAt > m ? s.lastActiveAt : m), '')]))
  const root = (t: ThreadView) => about[t.id]?.publishedFrom ?? t.id
  const newest = [...bots].sort((a, b) => at.get(b.id)!.localeCompare(at.get(a.id)!))
  return [...new Set(newest.map(root))].flatMap((id) => newest.filter((t) => root(t) === id))
}

/** How many questions a bot, or a thread under it, waits on the person for. */
export const asksOf = (needs: readonly derive.NeedsYouRow[], bot: string): number =>
  needs.filter((n) => n.topId === bot && (n.kind === 'need' || n.kind === 'ask')).length

const teams = new WeakMap<Rows, { me: string; view: ThreadView[] }>()

// Team (work 221): teammates' open top-level threads the person may open, newest activity first. Access, not
// presence: they never reach Home, the needs or the badge, and only show in the list in Team mode.
export function teamView(rows: Rows, me: string): ThreadView[] {
  const hit = teams.get(rows)
  if (hit && hit.me === me) return hit.view
  const ix = ixOf(rows)
  const theirs = ix.top.filter((t) => t.owner.id !== me && !t.bot && !derive.isDone(t) && !derive.isConversation(ix, t.id))
  const view = views(rows, me, [...theirs].sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt)).slice(0, 30))
  teams.set(rows, { me, view })
  return view
}

const unders = new WeakMap<Rows, Map<string, UnderView>>()

// The threads directly under one, as its row in the list and its page's Threads section show them.
export function underView(rows: Rows, me: string, sid: string): UnderView {
  let m = unders.get(rows)
  if (!m) unders.set(rows, (m = new Map<string, UnderView>()))
  const key = `${me}:${sid}`
  const hit = m.get(key)
  if (hit) return hit
  const u = derive.threadsUnder(ixOf(rows), sid)
  const view = { open: views(rows, me, u.open), finished: views(rows, me, u.finished), done: views(rows, me, u.done) }
  m.set(key, view)
  return view
}

// How many of the person's open threads are working now, at any depth.
export function workingCount(rows: Rows, me: string): number {
  const count = (ts: readonly ThreadView[]): number =>
    ts.reduce((n, t) => n + (derive.isWorking(t.session) ? 1 : 0) + count(underView(rows, me, t.id).open), 0)
  const l = derive.listOf(ixOf(rows), me)
  return count(views(rows, me, l.bots)) + count(views(rows, me, l.things)) + count(views(rows, me, l.loose))
}

// The open threads a message can go to, by last activity, each with the ones under it, but for `but`.
// `nested`: a thread it is under is listed above it, which `but` is not.
export function placesView(rows: Rows, me: string, l: ListView, but: string | null): (ThreadView & { nested: boolean })[] {
  const out: (ThreadView & { nested: boolean })[] = []
  const walk = (t: ThreadView, nested: boolean) => {
    const listed = t.id !== but
    if (listed) out.push({ ...t, nested })
    for (const k of underView(rows, me, t.id).open) walk(k, nested || listed)
  }
  for (const t of openTops(l).sort((a, b) => b.session.lastActiveAt.localeCompare(a.session.lastActiveAt))) walk(t, false)
  return out
}

/** The schedules of one thread that are not ended, oldest first. */
export const schedulesOf = (rows: Rows, sid: string): readonly ScheduleRow[] => (ixOf(rows).schedules.get(sid) ?? NONE) as unknown as readonly ScheduleRow[]

const scheduled = new WeakMap<Rows, { me: string; view: ScheduleRow[] }>()

// Scheduled (design 027 4.3): the person's schedules, the ones to look at first.
export function scheduledView(rows: Rows, me: string): ScheduleRow[] {
  const hit = scheduled.get(rows)
  if (hit && hit.me === me) return hit.view
  const view = derive.scheduledOf(ixOf(rows), me) as unknown as ScheduleRow[]
  scheduled.set(rows, { me, view })
  return view
}

// What a run reported, as its row says it: its thread's last note, else that thread's title,
// or what it said in the schedule's own thread.
export function reportOf(rows: Rows, run: ScheduleRun | null): string | null {
  const sid = run?.started?.sessionId
  if (!run || !sid) return null
  const from = Date.parse(run.createdAt)
  const to = run.endedAt ? Date.parse(run.endedAt) : Infinity
  let last: { what: string; at: number } | null = null
  for (const n of rows.note.values()) {
    const at = new Date(n.createdAt).getTime()
    if (n.sessionId === sid && at >= from && at <= to && (!last || at >= last.at)) last = { what: n.what, at }
  }
  if (last) return last.what
  const s = rows.session.get(sid)
  if (sid !== run.sessionId) return s?.title ?? null
  // In the schedule's own thread, what it said there, until another turn has ended.
  return s?.lastTurn?.id === run.started?.turnId ? readLine(s?.lastTurn?.text) : null
}

const homes = new WeakMap<Rows, { me: string; view: derive.HomeView }>()

// Home (design 026 4.2): Needs you, Suggested, Since you were last here.
export function homeView(rows: Rows, me: string): derive.HomeView {
  const hit = homes.get(rows)
  if (hit && hit.me === me) return hit.view
  const view = derive.homeOf(ixOf(rows), me)
  homes.set(rows, { me, view })
  return view
}

const names = new WeakMap<Rows, Map<string, string>>()

// The members the rows name, by id: each thread's owner. Messages from the app carry only their author's id.
export function namesOf(rows: Rows): Map<string, string> {
  const hit = names.get(rows)
  if (hit) return hit
  const m = new Map<string, string>()
  for (const s of rows.session.values()) if (s.owner.name) m.set(s.owner.id, s.owner.name)
  names.set(rows, m)
  return m
}
