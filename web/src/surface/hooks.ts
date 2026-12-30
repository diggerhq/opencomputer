import { createContext, useContext, useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useStore } from 'zustand'
import type { HighlightRow, ScheduleRow, derive } from '@opencomputer/sdk/computer'
import { highlightsOf } from './store/passage'
import { sentItems } from './store/routes'
import { runInWords } from './store/schedule-words'
import type { State } from './store/surface-state'
import type { Surface } from './store/surface-store'
import { answeredWords, buildTranscript, opLines, refusedNow, unsent, type Item, type Refused } from './store/transcript'
import { chatOf, homeView, listView, namesOf, reportOf, scheduledView, schedulesOf, threadView, underView, workingCount, type ListView, type ThreadView, type UnderView } from './store/views'

// How components read the store: selectors, never a fetch (spec 26.2).

export const SurfaceContext = createContext<Surface | null>(null)

export function useSurface(): Surface {
  const s = useContext(SurfaceContext)
  if (!s) throw new Error('no surface')
  return s
}

export function useS<T>(select: (s: State) => T): T {
  return useStore(useSurface().store, select)
}

export const useList = (): ListView => useS((s) => listView(s.rows, s.me, s.counts))

export const useHome = (): derive.HomeView => useS((s) => homeView(s.rows, s.me))

export const useSchedules = (sid: string): readonly ScheduleRow[] => useS((s) => schedulesOf(s.rows, sid))

/** The person's schedules, the ones to look at first. */
export const useScheduled = (): ScheduleRow[] => useS((s) => scheduledView(s.rows, s.me))

export const useWorkingCount = (): number => useS((s) => workingCount(s.rows, s.me))

export function useHighlights(sid: string): HighlightRow[] {
  const rows = useS((s) => s.rows.highlight)
  return useMemo(() => highlightsOf(rows.values(), sid), [rows, sid])
}

export const useThread = (sid: string | null): ThreadView | undefined =>
  useS((s) => (sid ? threadView(s.rows, s.me, sid) : undefined))

/**
 * The session a page's conversation is read from and written to: the thread itself, and for a bot the
 * reader's own conversation with it (design 028 8.3), null until there is one.
 */
export const useChat = (sid: string): string | null => useS((s) => chatOf(s.rows, s.me, sid))

const NO_UNDER: UnderView = { open: [], finished: [], done: [] }
export const useUnder = (sid: string | null): UnderView => useS((s) => (sid ? underView(s.rows, s.me, sid) : NO_UNDER))

export interface Conversation {
  // With the reply being written, as the message it will be.
  items: Item[]
  // False until there is enough of it to draw: nothing is drawn in parts (work 139).
  loaded: boolean
  // Events exist before the first one held: `surface.earlier` reads a page of them.
  hasEarlier: boolean
  working: boolean
  // The session has a row: its conversation exists to be read.
  known: boolean
}

const NO_EVENTS: never[] = []

// The person's refused messages still theirs to act on, oldest first (the thread's next step).
export function useRefused(sid: string): Refused[] {
  const surface = useSurface()
  const events = useS((s) => (s.convos[sid]?.loaded && s.convos[sid]?.events) || NO_EVENTS)
  const inbox = useS((s) => s.rows.session.get(sid)?.inbox ?? NO_EVENTS)
  const pending = useS((s) => s.pending)
  return useMemo(() => refusedNow(events, pending, inbox, sid, surface.me), [events, pending, inbox, sid, surface])
}

// A session's conversation, watched while something shows it, with what was done to the thread
// (renamed, moved, marked done) as lines where it happened.
// The rows' names with the organization's members added, a teammate who owns no thread one can see included.
function withMembers(names: Map<string, string>, members?: readonly { id: string; name: string }[]): ReadonlyMap<string, string> {
  if (!members?.length) return names
  const all = new Map(names)
  for (const m of members) if (m.name && !all.has(m.id)) all.set(m.id, m.name)
  return all
}

export function useConversation(sid: string | null): Conversation {
  const surface = useSurface()
  useEffect(() => (sid ? surface.watch(sid) : undefined), [surface, sid])
  const convo = useS((s) => (sid ? s.convos[sid] : undefined))
  const session = useS((s) => (sid ? s.rows.session.get(sid) : undefined))
  const pending = useS((s) => s.pending)
  const attachments = useS((s) => s.attachments)
  const ops = useS((s) => s.rows.op)
  const needs = useS((s) => s.rows.need)
  const loaded = convo?.loaded ?? false
  const hasEarlier = convo?.hasEarlier ?? false
  const events = (loaded && convo?.events) || NO_EVENTS
  const open = convo?.open ?? null
  // The organization's members name who wrote each app message; the rows' owners fill in where they cannot be read.
  const members = useQuery({ queryKey: ['surface', 'people'], queryFn: () => surface.host.people?.() ?? null, staleTime: 60_000, retry: false }).data?.members
  const items = useMemo(() => {
    if (!sid) return []
    const rows = surface.get().rows
    // Structural lines are placed by time, so those older than the window
    // wait for the events they belong between.
    const from = hasEarlier ? events[0]?.createdAt : undefined
    const lines = opLines(ops.values(), { sessionId: sid }, {
      thread: (id) => rows.session.get(id)?.title ?? 'A thread',
      me: `user:${surface.me}`,
    })
    const base = buildTranscript(events, surface.me, open, answeredWords([...needs.values()].filter((n) => n.sessionId === sid)), withMembers(namesOf(rows), members))
    const held = lines.filter((i) => loaded && (!from || i.at >= from))
    // A refused message is history, placed by when it was sent: pinned at the end, the agent's later
    // replies would be drawn above it. Only what still waits stays at the end.
    // One still to act on is by the box (the tray's step, useRefused), not here as well.
    const now = new Set(refusedNow(events, pending, session?.inbox ?? NO_EVENTS, sid, surface.me).map((r) => r.id))
    const outbox = unsent(events, pending, session?.inbox ?? NO_EVENTS, sid, attachments).filter((i) => !now.has(i.key))
    // Before the events load, there is nothing to place it among: at the end, as before.
    const isRefused = (i: Item) => loaded && (i.kind !== 'user' || i.state === 'failed')
    const waiting = outbox.filter((i) => !isRefused(i))
    // One older than the window waits, like a line, for the events it belongs between.
    const sent = sentItems(ops.values(), sid)
    const placed = [...held, ...sent.placed.filter((i) => loaded && (!from || i.at >= from)), ...outbox.filter((i) => isRefused(i) && (!from || i.at >= from))]
    const merged = placed.length ? [...base, ...placed].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)) : base
    return [...merged, ...sent.held, ...waiting]
  }, [surface, sid, events, loaded, hasEarlier, open, pending, attachments, session?.inbox, ops, needs, members])
  return {
    items,
    loaded,
    hasEarlier,
    known: !!session,
    working: session?.status === 'running' || session?.status === 'starting',
  }
}

/** The pull request a schedule waits on, "PR #412". */
export function usePull(s: ScheduleRow): string | null {
  const ref = useS((st) => (s.when.type === 'event' ? st.rows.result.get(s.when.resultId)?.ref : undefined))
  const n = ref && /\/pull\/(\d+)/.exec(ref)?.[1]
  return n ? `PR #${n}` : null
}

/** "Last: Acme raised Pro", or null before its first run. */
export function useLast(s: ScheduleRow): string | null {
  return useS((st) => {
    if (!s.lastRun) return null
    const words = runInWords(s.lastRun, reportOf(st.rows, s.lastRun))
    return s.lastRun.status === 'reported' ? words : words[0].toLowerCase() + words.slice(1)
  })
}

/** The bot or thing home's box sends to, or null when it starts one. */
export function useScope(): { target: ThreadView | null; targets: ThreadView[] } {
  const id = useS((s) => s.scope)
  const { bots, things } = useList()
  const targets = [...bots, ...things]
  return { target: targets.find((t) => t.id === id) ?? null, targets }
}
