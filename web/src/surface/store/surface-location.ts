import type { StoreApi } from 'zustand/vanilla'
import { Refused, type Client, type ResultRow, type Row } from '@opencomputer/sdk/computer'
import { NOWHERE, type Host, type Location } from '../host'
import { navOf, neighbour, rowsOf, selected, type Nav } from './list-rows'
import { readRow } from './rows'
import { detailsOf, type State, type TrackTab } from './surface-state'
import type { Mutate } from './surface-results'
import type { ListView } from './views'

function without<T>(r: Record<string, T>, key: string): Record<string, T> {
  const next = { ...r }
  delete next[key]
  return next
}

// Where the person is, and what follows a change (work 171 §3.3, item 9):
// going somewhere, the selection, the panes, and `after()`, which reads what
// is open, notifies and keeps the screen somewhere real.
export function whereabouts({
  host,
  client,
  me,
  store,
  list,
  mutate,
  onServer,
  addUnder,
  notify,
  visible,
  stops,
}: {
  host: Host
  client: Client
  me: string
  store: StoreApi<State>
  list: () => ListView
  mutate: Mutate
  // The server holds this session: in the feed, or read by query.
  onServer: (sid: string) => boolean
  // Rows read by query are held beneath the feed's.
  addUnder: (rows: Row[]) => void
  notify: (l: ListView, synced: boolean) => void
  visible: () => boolean
  stops: (() => void)[]
}) {
  const get = store.getState
  const set = store.setState
  const place = (sid: string) => get().rows.place.get(sid)

  function after() {
    const s = get()
    if (!s.ready) return
    // Opening a thread reads it (R7): the bold and the ring clear. Its
    // details in a track's side pane read it too.
    const sid = s.loc.thread
    const reading = sid ?? detailsOf(s)
    if (reading && visible() && !s.loc.result) {
      const row = s.rows.session.get(reading)
      const read = readRow((id) => s.rows.read.get(id), me, reading)?.readSeq ?? 0
      if (row && row.lastSeq > read && onServer(reading)) mutate('read.set', { sid: reading, seq: row.lastSeq })
    }
    // An agent wrapped the open thread in a new track (J3): its row stays in sight.
    const around = sid ? s.rows.place.get(sid)?.trackId : null
    if (around && s.openTracks[around] === undefined) set({ openTracks: { ...s.openTracks, [around]: true } })
    if (sid && s.rows.session.has(sid)) shown.add(sid)
    // The thread that was open is gone: a start-box thread that became a track
    // lands on the track (J5), anything else on the start box. One a link named
    // and the feed does not hold is read by itself; one the server does not
    // have is shown as not found.
    if (sid && s.synced && !s.rows.session.has(sid)) {
      let track: string | null = null
      for (const t of s.rows.track.values()) if (t.createdBy === `agent:${sid}`) track = t.id
      if (track || shown.has(sid)) go({ ...NOWHERE, track, start: !track }, { replace: true })
      else lookUp(sid)
    } else if (!sid && s.loc.track && s.synced && !s.rows.track.has(s.loc.track)) {
      go({ ...NOWHERE, start: true }, { replace: true })
    }
    // Only a new block is announced outside the app (R27).
    notify(list(), s.synced)
  }

  // Threads that were on screen, and threads read by themselves (once each).
  const shown = new Set<string>()
  const looked = new Set<string>()
  function lookUp(sid: string) {
    if (looked.has(sid)) return
    looked.add(sid)
    client.read<{ rows: Row[] }>(`/work/threads/${encodeURIComponent(sid)}`).then(
      (reply) => {
        if (get().unopened[sid]) set({ unopened: without(get().unopened, sid) })
        addUnder(reply.rows)
      },
      (e: unknown) => {
        if (e instanceof Refused && e.code === 'session_not_found') return set({ missing: { ...get().missing, [sid]: true } })
        // Offline or failing: said, and read again when it is next named.
        looked.delete(sid)
        if (!get().unopened[sid]) set({ unopened: { ...get().unopened, [sid]: true } })
      },
    )
  }

  // Going somewhere is a step Back returns from. Moving the selection is not
  // (025 §8.12.5): it takes the place of where the person was, so Back leaves
  // the screen and never walks through selections.
  function go(loc: Location, opt?: { replace?: boolean }) {
    const s = get()
    const change: Partial<State> = { loc }
    const track = loc.thread ? (s.rows.place.get(loc.thread)?.trackId ?? null) : loc.track
    // A track opens in the list when something in it is selected (R12).
    if (track && !s.openTracks[track]) change.openTracks = { ...s.openTracks, [track]: true }
    set(change)
    host.location.set(loc, opt)
    after()
  }
  stops.push(
    host.location.onChange((loc) => {
      set({ loc })
      after()
    }),
  )
  host.onOpen((t) => {
    if (t.new) go({ ...NOWHERE, start: true })
    else if (t.threadId) {
      // A track's agent has no row of its own: open its track.
      const s = get()
      for (const k of s.rows.track.values())
        if (k.agentSession === t.threadId) return go({ ...NOWHERE, track: k.id })
      go({ ...NOWHERE, thread: t.threadId })
    } else if (t.trackId) go({ ...NOWHERE, track: t.trackId })
  })

  const actions = {
    // -- going places (only ever on the person's click, R22) --
    // `replace`: the selection moved, which is not a step (see go()).
    openThread(sid: string, o?: { replace?: boolean }) {
      go({ ...NOWHERE, thread: sid }, o)
    },
    openTrack(tid: string, o?: { replace?: boolean }) {
      go({ ...NOWHERE, track: tid }, o)
    },
    openStart() {
      go({ ...NOWHERE, start: true })
    },
    // Selecting a row of the list, by a click or a key. A thread under its
    // track opens as the track's details (work 155). `narrow`: the window is
    // a phone's, where the list covers the pane and details are a sheet: the
    // open row puts the pane in front, and a thread opens on its own.
    select(nav: Nav, o?: { narrow?: boolean; replace?: boolean }) {
      const s = get()
      if (o?.narrow && selected(s, nav)) {
        if (!s.listHidden) actions.toggleList()
        return
      }
      const step = o?.replace ? { replace: true } : undefined
      if (nav.kind === 'track') actions.openTrack(nav.id, step)
      else if (nav.kid && !o?.narrow) actions.openDetails(nav.id, step)
      else actions.openThread(nav.id, step)
    },
    // Selects the row `by` rows from the open one, in the order the list
    // draws them, and says which it was. The move takes the place of where
    // the person was in the host's history: Back leaves the screen.
    move(by: number, o?: { narrow?: boolean }): Nav | null {
      const s = get()
      const rows = rowsOf(list(), s.openTracks, s.trackEarlierOpen, s.earlierOpen, s.earlierNext[''])
      const next = neighbour(s, navOf(rows), by)
      if (next) actions.select(next, { ...o, replace: true })
      return next
    },
    // A thread a link named that could not be read: read it again.
    retryThread(sid: string) {
      set({ unopened: without(get().unopened, sid) })
      lookUp(sid)
    },
    openResult(r: ResultRow) {
      // A preview opens in the browser: the app's shell allows no frames (spec 24.2).
      if (r.type === 'preview') return host.openExternal(r.ref)
      // A file at an address opens there; one in the workspace opens in the review pane.
      if ((r.type === 'file' || r.type === 'document') && /^https?:/.test(r.ref)) return host.openExternal(r.ref)
      const s = get()
      // A device opens as a tab in its track's side pane, the track's
      // conversation beside; a thread in no track has its own side pane.
      if (r.type === 'device') {
        const tid = place(r.sessionId)?.trackId
        if (tid) {
          set({
            trackTab: { ...s.trackTab, [tid]: 'device' },
            trackDevice: { ...s.trackDevice, [tid]: r.sessionId },
            sideHidden: false,
          })
          if (s.loc.thread || s.loc.track !== tid || s.loc.result) return actions.openTrack(tid)
          return after()
        }
        set({ sideHidden: false })
        if (s.loc.thread === r.sessionId) return after()
        return actions.openThread(r.sessionId)
      }
      go({ ...NOWHERE, thread: s.loc.thread, track: s.loc.track, result: r.id })
    },
    closeResult() {
      const s = get()
      if (s.loc.result) go({ ...s.loc, result: null })
    },
    // Flips the track's side pane to a tab, opening the pane; from a thread,
    // to the track, where the pane is.
    setTrackTab(tid: string, tab: TrackTab) {
      const s = get()
      set({ trackTab: { ...s.trackTab, [tid]: tab }, sideHidden: false })
      if (s.loc.thread) actions.openTrack(tid)
      else after()
    },
    // A thread's details in its track's side pane (work 155), the track's
    // conversation beside. A thread in no track opens on its own.
    openDetails(sid: string, o?: { replace?: boolean }) {
      const tid = place(sid)?.trackId
      if (!tid) return actions.openThread(sid, o)
      const s = get()
      set({
        trackTab: { ...s.trackTab, [tid]: 'thread' },
        trackThread: { ...s.trackThread, [tid]: sid },
        sideHidden: false,
      })
      if (s.loc.thread || s.loc.track !== tid || s.loc.result) actions.openTrack(tid, o)
      else after()
    },
    closeDetails(tid: string) {
      const s = get()
      set({
        trackThread: without(s.trackThread, tid),
        ...(s.trackTab[tid] === 'thread' && { trackTab: { ...s.trackTab, [tid]: 'threads' as const } }),
      })
    },
    closeDevice(tid: string) {
      const s = get()
      set({
        trackDevice: without(s.trackDevice, tid),
        ...(s.trackTab[tid] === 'device' && { trackTab: { ...s.trackTab, [tid]: 'threads' as const } }),
      })
    },
    toggleSide() {
      set({ sideHidden: !get().sideHidden })
      after()
    },
    toggleList() {
      set({ listHidden: !get().listHidden })
    },
  }

  return { go, after, actions }
}
