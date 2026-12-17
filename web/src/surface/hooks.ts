import { createContext, useContext, useEffect, useMemo } from 'react'
import { useStore } from 'zustand'
import type { State } from './store/surface-state'
import type { Surface } from './store/surface-store'
import { buildTranscript, opLines, sessionItems, unsent, type Item, type Joined, type LinesScope, type Names } from './store/transcript'
import { findTrack, type ListView, type ThreadView, type TrackView } from './store/views'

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

// The views are the store's own: its indexes and caches are not shared.
export const useList = (): ListView => {
  const { views } = useSurface()
  return useS((s) => views.listView(s.rows, s.me, s.loc.thread, s.counts))
}

export const useThread = (sid: string | null): ThreadView | undefined => {
  const { views } = useSurface()
  return useS((s) => (sid ? views.threadView(s.rows, s.me, sid) : undefined))
}

export const useTrack = (tid: string | null): TrackView | undefined => findTrack(useList(), tid)

// The track a pane belongs to: an open thread's own, else the one selected.
export const useOpenTrackId = (): string | null =>
  useS((s) => (s.loc.thread ? (s.rows.place.get(s.loc.thread)?.trackId ?? null) : s.loc.track))

export interface Conversation {
  // With the reply being written, as the message it will be.
  items: Item[]
  // False only for a conversation never seen on this device.
  loaded: boolean
  working: boolean
}

const NO_EVENTS: never[] = []

// What a conversation is given from outside to draw its structural lines: the
// names they say, and, on today's rows, the sessions that joined it.
export interface Outside {
  names: Names
  joined?: readonly Joined[]
}

// The names today's rows give: a track stands where the area will, and a
// thread where the work will. Read when a line is built, not watched.
export function useNames(): Names {
  const surface = useSurface()
  return useMemo(
    () => ({
      area: (id) => surface.get().rows.track.get(id)?.name ?? 'a track',
      work: (id) => surface.get().rows.session.get(id)?.title ?? 'A thread',
      session: (id) => surface.get().rows.session.get(id)?.title ?? 'A thread',
      get me() {
        return `user:${surface.me}`
      },
    }),
    [surface],
  )
}

// A session's conversation, watched while something shows it: the session's
// log, and nothing of what the session belongs to. `lines` with `outside` adds
// the structural lines in that scope; both must keep their identity between
// renders, since the transcript is rebuilt when either changes.
export function useConversation(sid: string | null, lines?: LinesScope, outside?: Outside): Conversation {
  const surface = useSurface()
  useEffect(() => (sid ? surface.watch(sid) : undefined), [surface, sid])
  const convo = useS((s) => (sid ? s.convos[sid] : undefined))
  const session = useS((s) => (sid ? s.rows.session.get(sid) : undefined))
  const pending = useS((s) => s.pending)
  const attachments = useS((s) => s.attachments)
  const ops = useS((s) => s.rows.op)
  const events = convo?.events ?? NO_EVENTS
  const open = convo?.open ?? null
  const names = outside?.names
  const joined = outside?.joined
  const items = useMemo(() => {
    if (!sid) return []
    const base = buildTranscript(events, surface.me, open)
    const extra = lines && names ? [...opLines(ops.values(), lines, names), ...sessionItems(joined ?? NO_EVENTS)] : NO_EVENTS
    const merged = extra.length ? group([...base, ...extra].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) : base
    return [...merged, ...unsent(events, pending, session?.inbox ?? NO_EVENTS, sid, attachments)]
  }, [surface, sid, lines, names, joined, events, open, pending, attachments, session?.inbox, ops])
  return {
    items,
    loaded: convo?.loaded ?? false,
    working: session?.status === 'running' || session?.status === 'starting',
  }
}

// Sessions that joined one after another share one group.
function group(items: Item[]): Item[] {
  const out: Item[] = []
  for (const i of items) {
    const last = out[out.length - 1]
    if (i.kind === 'sessions' && last?.kind === 'sessions')
      out[out.length - 1] = { ...last, ids: `${last.ids},${i.ids}` }
    else out.push(i)
  }
  return out
}
