import { createStore, type StoreApi } from 'zustand/vanilla'
import {
  makeId,
  type Answer,
  type Failure,
  type FeedFrame,
  type MutationArgs,
  type MutationName,
  type Pending,
  type Row,
  type SettingsPatch,
} from '@opencomputer/sdk/computer'
import type { Location } from '../host'
import { NOWHERE } from '../host'
import { trackLinkCopied } from '@/lib/funnel-analytics'
import { watchConversations } from './conversations'
import { hotPathMeter, appTurnFact } from './hot-path'
import { saveMerged } from './doc-save'
import { OUT_OF_CREDITS, sayFailure, sayMergeFailure, whatFailed } from './failure-text'
import { hurriedClient } from './hurried-client'
import { overlay } from './overlay'
import { pageWake } from './page-wake'
import { serverReads } from './server-reads'
import { applyFrame, Draft, emptyRows, type Rows } from './rows'
import { KEPT, NO_COUNTS, type Kept, type Layout, type State, type SurfaceOptions, type Theme, type Toast, SIDE_WIDTH, TRACK_TABS } from './surface-state'
import { draftsAndAttachments } from './surface-drafts'
import { whereabouts } from './surface-location'
import { threadAndTrackMutations } from './surface-mutations'
import { blockNotifier } from './surface-notify'
import { resultsAndMerge } from './surface-results'
import { createViews, type Counts, type ListView } from './views'

// The surface's one store (spec 26.2): what the server last said, the
// person's unconfirmed writes replayed on top, and what is open on screen.
// Components read it through selectors and never await. Its parts are split
// along their seams (work 171 §3.3, item 9): where the person is and
// `after()` (surface-location), drafts and attachments (surface-drafts),
// notifying (surface-notify), results and merge (surface-results), and the
// mutations of threads and tracks (surface-mutations). What they share (the
// rows, the client's writes, the toasts) stays here.

export type Surface = ReturnType<typeof createSurface>

export function createSurface(o: SurfaceOptions) {
  const { host } = o
  const me = host.principal.subject
  const { client, hurry } = hurriedClient(host, o.storage)

  let kept: Partial<Kept> = {}
  try {
    kept = JSON.parse(o.kept?.get() ?? '{}') as Partial<Kept>
  } catch {
    // A cache that does not parse is dropped.
  }
  // Tabs kept before the two-pane page (`activity`) are dropped: the side pane opens on its default.
  if (kept.trackTab)
    kept.trackTab = Object.fromEntries(
      Object.entries(kept.trackTab).filter(([, t]) => (TRACK_TABS as readonly string[]).includes(t)),
    )
  const here = host.location.get()
  const somewhere = here.thread || here.track || here.start

  const store: StoreApi<State> = createStore<State>(() => ({
    me,
    ready: false,
    synced: false,
    status: 'connecting',
    base: emptyRows(),
    rows: emptyRows(),
    pending: [],
    attachments: [],
    canAttach: true,
    counts: NO_COUNTS,
    convos: {},
    toasts: [],
    unmerged: {},
    palette: false,
    keysSheet: false,
    earlierNext: {},
    missing: {},
    unopened: {},
    layout: {},
    trackTab: {},
    trackThread: {},
    trackDevice: {},
    listHidden: false,
    sideHidden: false,
    sideWidth: SIDE_WIDTH,
    openTracks: {},
    earlierOpen: false,
    trackEarlierOpen: {},
    drafts: {},
    draftAttachments: {},
    startSession: null,
    theme: 'system',
    reviewMode: 'summary',
    previewsHidden: false,
    ...kept,
    loc: somewhere ? here : (kept.loc ?? NOWHERE),
  }))
  const get = store.getState
  const set = store.setState

  // ---- rows ----

  // Rows read by query (Earlier's pages, search): beneath the feed's.
  let under: Rows = emptyRows()
  const answered = new Map<string, Extract<Pending, { kind: 'answer' | 'dismiss' }>>()
  const compose = (base: Rows, pending: Pending[]): Rows => {
    const d = new Draft(base)
    for (const kind of ['session', 'place', 'track', 'result'] as const)
      for (const row of under[kind].values()) {
        const have = d.get(kind, row.id)
        if (!have || have.version < row.version) d.set(row)
      }
    // An answer leaves `pending` on its 2xx reply, which can come before the
    // feed's row: until that row says the ask is closed the answer stays on
    // top, so the dot does not come back and is not announced again.
    for (const p of pending) if (p.kind === 'answer' || p.kind === 'dismiss') answered.set(p.key, p)
    const held: Pending[] = []
    for (const [key, p] of answered) {
      if (pending.some((x) => x.key === key)) continue
      if (base.session.get(p.sessionId)?.asks.some((x) => x.id === p.askId && x.status === 'open')) held.push(p)
      else answered.delete(key)
    }
    return overlay(d.done(), held.length ? [...pending, ...held] : pending, me)
  }
  const recompose = (change: Partial<State> = {}) => {
    const s = { ...get(), ...change }
    set({ ...change, rows: compose(s.base, s.pending) })
    after()
  }
  // The server counts every thread under Earlier; the ones read by query are
  // then held as rows too, so the count shown leaves those out.
  let served = NO_COUNTS
  const counted = (base: Rows): Counts => {
    const c: Counts = { earlier: served.earlier, trackEarlier: { ...served.trackEarlier } }
    for (const p of under.place.values()) {
      if (p.earlierAt === null || base.place.has(p.id)) continue
      if (p.trackId) c.trackEarlier[p.trackId] = Math.max(0, (c.trackEarlier[p.trackId] ?? 0) - 1)
      else c.earlier = Math.max(0, c.earlier - 1)
    }
    return c
  }
  const addUnder = (rows: Row[]) => {
    const d = new Draft(under)
    for (const row of rows) d.set(row)
    under = d.done()
    recompose({ counts: counted(get().base) })
    for (const sid of watching.keys()) begin(sid)
  }
  // The server holds this session: in the feed, or read by query.
  const onServer = (sid: string) => get().base.session.has(sid) || under.session.has(sid)

  const stops: (() => void)[] = []
  const onFrame = (frame: FeedFrame) => {
    const s = get()
    // The pending copies this frame confirms have already left `pending()`
    // (the SDK drops them in the same step), so one set shows neither twice.
    const base = applyFrame(s.base, frame)
    if (frame.counts) served = frame.counts
    set({
      base,
      pending: client.pending().get(),
      counts: frame.counts ? counted(base) : s.counts,
      synced: s.synced || s.status === 'online',
    })
    for (const sid of watching.keys()) begin(sid)
    recompose()
  }

  // ---- what follows a change: reading, notifying, staying somewhere real ----

  // This store's views: their indexes and caches live and die with it.
  const views = createViews()
  const list = (): ListView => {
    const s = get()
    return views.listView(s.rows, me, s.loc.thread, s.counts)
  }
  const visible = o.visible ?? (() => typeof document === 'undefined' || document.visibilityState === 'visible')

  // ---- where the person is ----

  const where = whereabouts({
    host,
    client,
    me,
    store,
    list,
    mutate,
    onServer,
    addUnder,
    notify: blockNotifier(host),
    visible,
    stops,
  })
  const { go } = where
  function after() {
    where.after()
  }
  host.onAnswer?.((a) => {
    client.answer(a.threadId, a.askId, { decision: a.choice === 'allow' ? 'allow' : 'deny' })
    sync()
  })

  // ---- writes ----

  const sync = () => recompose({ pending: client.pending().get() })
  const toast = (t: Omit<Toast, 'id'>) => {
    const id = makeId('op')
    set({ toasts: [...get().toasts.slice(-2), { ...t, id }] })
    setTimeout(() => dismissToast(id), t.undo ? 8000 : 5000)
  }
  const dismissToast = (id: string) => set({ toasts: get().toasts.filter((t) => t.id !== id) })

  function mutate<N extends MutationName>(name: N, args: MutationArgs[N]) {
    const r = client.mutate(name, args)
    r.settled.catch(() => {})
    sync()
    return r
  }
  const settle = (r: { settled: Promise<void> }) => {
    r.settled.catch(() => {})
    sync()
  }

  // ---- drafts and attachments ----

  const drafts = draftsAndAttachments({ client, store, toast })
  const { draftKeyOf, setDraftAttachments, onAttachments, dropUnknown, attachmentsOf } = drafts

  const onFailure = (f: Failure) => {
    answered.delete(f.entry.key)
    sync()
    const e = f.entry
    if (e.kind === 'mutation' && e.name === 'read.set') return
    // saveDoc merges and saves again.
    if (e.kind === 'mutation' && e.name === 'doc.save' && f.code === 'conflict') return
    const what = whatFailed(e)
    if (e.kind === 'mutation' && (e.name === 'result.merge' || e.name === 'result.revert')) {
      const why = sayMergeFailure(f)
      const id = (e.args as { resultId: string }).resultId
      if (e.name === 'result.merge') set({ unmerged: { ...get().unmerged, [id]: { why, head: get().base.result.get(id)?.pull?.head ?? null } } })
      return toast({ text: `${what}: ${why}`, tone: 'error' })
    }
    // What the person typed is not lost: it goes back in its box, unless
    // something new was typed there meanwhile.
    if (e.kind === 'turn' || e.kind === 'session') {
      const input = e.kind === 'turn' ? e.input : e.body.input
      const key = e.kind === 'session' ? 'new' : draftKeyOf(e.sessionId)
      if (input && !get().drafts[key]) actions.setDraft(key, input)
      // Its files too (work 126): the client still holds them, and one that
      // failed (the server refused the message for it) shows why, to be taken out.
      const ids = e.kind === 'turn' ? e.attachments : e.body.attachments
      if (ids?.length && !get().draftAttachments[key]?.length) {
        setDraftAttachments(key, ids)
        if (e.kind === 'session' && !get().startSession) set({ startSession: e.sessionId })
      }
    }
    const billing = host.billing
    toast({
      text: `${what}: ${sayFailure(f)}`,
      tone: 'error',
      action: billing && OUT_OF_CREDITS.has(f.code) ? { label: 'Add credits', run: () => host.openExternal(billing) } : undefined,
    })
  }

  // ---- conversations ----

  // The hot path's times (design 022, 8.2), one fact per turn to the API's telemetry; never fails anything.
  const meter = hotPathMeter({
    now: () => Date.now(),
    afterPaint: (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => fn()) : setTimeout(fn, 0)),
    visible: () => typeof document === 'undefined' || document.visibilityState === 'visible',
    clock: () => client.clock?.() ?? null,
    report: (t) =>
      void host.api
        .fetch('/telemetry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(appTurnFact(t)) })
        .catch(() => {}),
  })
  if (typeof document !== 'undefined') {
    const changed = () => meter.visibilityChanged()
    document.addEventListener('visibilitychange', changed)
    stops.push(() => document.removeEventListener('visibilitychange', changed))
  }
  const { watching, begin, watch } = watchConversations({ client, store, onServer, meter })

  // ---- start ----

  void client.ready.then(() => {
    stops.push(client.feed(['session', 'place', 'track', 'result', 'proposal', 'doc', 'read', 'pref', 'machine', 'op']).subscribe(onFrame))
    stops.push(client.pending().subscribe((pending) => recompose({ pending })))
    stops.push(client.attachments().subscribe(onAttachments))
    stops.push(client.failures.subscribe(onFailure))
    stops.push((o.wake ?? pageWake)(hurry))
    stops.push(
      client.status.subscribe((status) => {
        set({ status })
        if (status === 'online') set({ synced: true })
      }),
    )
    dropUnknown(client.attachments().get())
    set({ ready: true, status: client.status.get(), pending: client.pending().get(), attachments: client.attachments().get() })
    recompose()
  })
  stops.push(
    store.subscribe((s, p) => {
      if (KEPT.some((k) => s[k] !== p[k])) o.kept?.set(JSON.stringify(Object.fromEntries(KEPT.map((k) => [k, s[k]]))))
    }),
  )

  const actions = {
    ...where.actions,
    setLayout(tid: string, layout: Layout) {
      set({ layout: { ...get().layout, [tid]: layout } })
    },
    setSideWidth(px: number) {
      set({ sideWidth: Math.round(px) })
    },
    toggleTrack(tid: string) {
      const s = get()
      set({ openTracks: { ...s.openTracks, [tid]: !s.openTracks[tid] } })
    },
    toggleEarlier(tid?: string) {
      const s = get()
      if (tid) set({ trackEarlierOpen: { ...s.trackEarlierOpen, [tid]: !s.trackEarlierOpen[tid] } })
      else set({ earlierOpen: !s.earlierOpen })
      const key = tid ?? ''
      if (get().earlierNext[key] === undefined) void actions.loadEarlier(tid)
    },
    // -- drafts and the files they carry --
    ...drafts.actions,
    setTheme(theme: Theme) {
      set({ theme })
    },
    setReviewMode(reviewMode: 'summary' | 'full') {
      set({ reviewMode })
    },
    setPreviewsHidden(previewsHidden: boolean) {
      set({ previewsHidden })
    },
    setPalette(palette: boolean) {
      set({ palette })
    },
    setKeysSheet(keysSheet: boolean) {
      set({ keysSheet })
    },
    toast,
    dismissToast,
    // The address of a thread or track, for a person or an agent. It grants nothing.
    canLink: !!host.link,
    copyLink(loc: Partial<Pick<Location, 'thread' | 'track'>>) {
      if (!host.link) return
      const target = loc.thread ? 'thread' : 'track'
      const id = loc.thread ?? loc.track ?? undefined
      navigator.clipboard.writeText(host.link({ ...NOWHERE, ...loc })).then(
        () => {
          toast({ text: 'Link copied' })
          trackLinkCopied(target, id)
        },
        () => toast({ text: 'Could not copy the link', tone: 'error' }),
      )
    },

    // -- talking --
    // A1, A22: the agent decides what this becomes; `open` lands on it. The
    // start box's files were uploaded to `startSession` (D8): that is the id.
    start(input: string, opt: { open: boolean; settings?: SettingsPatch }) {
      const attachments = attachmentsOf('new')
      const id = attachments ? (get().startSession ?? undefined) : undefined
      const r = client.createSession({ id, input, role: 'start', ...opt.settings, attachments })
      meter.sent(r.id, r.turnId)
      setDraftAttachments('new', [])
      set({ startSession: null })
      settle(r)
      if (opt.open) go({ ...NOWHERE, thread: r.id })
      return r.id
    },
    // A2, A3: a reply to a working agent steers it, read at its next step;
    // `now` stops what it is doing so it reads this at once (work 134).
    // `draftKey`: the composer whose files go with it (work 126); the
    // message waits for their uploads.
    send(sid: string, input: string, opt?: { now?: boolean; draftKey?: string }) {
      const st = get().rows.session.get(sid)?.status
      const busy = st === 'running' || st === 'starting'
      const attachments = opt?.draftKey ? attachmentsOf(opt.draftKey) : undefined
      if (opt?.draftKey) setDraftAttachments(opt.draftKey, [])
      const r = client.send(sid, input, { ifBusy: busy ? (opt?.now ? 'interrupt' : 'steer') : undefined, attachments })
      meter.sent(sid, r.turnId)
      settle(r)
    },
    answer(sid: string, askId: string, answer: Answer) {
      settle(client.answer(sid, askId, answer))
    },
    dismissAsk(sid: string, askId: string) {
      settle(client.dismiss(sid, askId))
    },
    // Also "Send now" for messages waiting on the running turn: it stops, and
    // the agent starts again from what is waiting (work 134).
    stop(sid: string) {
      settle(client.interrupt(sid))
    },
    // The model, effort or mode of an open session (spec 19.1).
    setSettings(sid: string, settings: SettingsPatch) {
      settle(client.settings(sid, settings))
    },
    // A secret goes to the session's sealed store, never through the
    // conversation; the agent's next message then closes its ask.
    async setSecret(sid: string, name: string, secret: { value: string; file: boolean }) {
      await client.setSecret(sid, name, secret)
      // Queued, not steered: a turn still running finishes before it reads this.
      const st = get().rows.session.get(sid)?.status
      settle(
        client.send(
          sid,
          `Secret $${name} is set for this session. It is available in your next command${secret.file ? ' as the path of a file holding it' : ''}. Continue.`,
          { ifBusy: st === 'running' || st === 'starting' ? 'queue' : undefined },
        ),
      )
    },

    // -- threads, tracks and suggestions --
    ...threadAndTrackMutations({ client, store, mutate, settle, toast, go }),
    // Merged three ways when the Doc moved meanwhile (spec 22.3).
    async saveDoc(tid: string, text: string, base: { rev: number; text: string }): Promise<{ conflicts: number }> {
      return saveMerged({ get, me, mutate, toast, send: (sid, input) => actions.send(sid, input) }, tid, text, base)
    },
    // -- results and undo --
    ...resultsAndMerge({ me, store, mutate, toast }),
    // Z: the last thing that offered an Undo.
    undoLast() {
      const t = [...get().toasts].reverse().find((x) => x.undo)
      if (!t) return false
      t.undo!()
      dismissToast(t.id)
      return true
    },

    // -- reads that are not streams --
    ...serverReads({ client, fetch: (path, init) => host.api.fetch(path, init), store, addUnder, toast }),
    openExternal(url: string) {
      host.openExternal(url)
    },
  }

  return {
    host,
    client,
    me,
    store,
    get,
    views,
    list,
    thread: (sid: string) => views.threadView(get().rows, me, sid),
    watch,
    ...actions,
    close() {
      for (const stop of stops) stop()
      for (const w of watching.values()) w.stop()
      client.close()
    },
  }
}
