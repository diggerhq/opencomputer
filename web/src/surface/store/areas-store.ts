import { createStore, type StoreApi } from 'zustand/vanilla'
import { makeId, workIdOf, type Answer, type AskAnswer, type Row, type WorkRow } from '@opencomputer/sdk/computer'
import {
  applyDelta,
  buildIndex,
  causeKey,
  emptyAreaRows,
  newSessionRow,
  newWorkRow,
  type AreaRows,
  type Delta,
  type Index,
} from './area-rows'
import {
  areaView,
  askButtons,
  needsView,
  workTitle,
  workView,
  STATE_LABEL,
  type AreaView,
  type NeedsView,
  type WorkView,
} from './area-views'
import type { AreasSource, Status } from './areas-source'
import {
  BOX_DRAFT,
  sameTarget,
  sendPlan,
  stepBack,
  targetArea,
  targetOnSelect,
  targetSession,
  touchRecent,
  validTarget,
  type Recent,
  type Sel,
  type Sending,
  type Target,
} from './box'
import { areaOfLocation, sameLocation, type Location, type LocationPort } from './location'

// The store of the view of areas and work (design 025 section 8.12.4): the
// rows, the views made of them, and what only this device holds: where the
// person is, what is selected, what the box points at and its draft.
//
// One rule runs through it: the selection, the target and the location change
// only in the actions a person's input calls. What arrives from the source
// (`apply`, the tick) rewrites rows and views and nothing else, so a screen
// never moves under the person.

// How long a work stays selected before it counts as seen.
const SEEN_AFTER_MS = 1000
const TOAST_MS = 8000

export interface Toast {
  id: string
  text: string
  // The words of its one action, and the action.
  action?: { label: string; run(): void }
}

// A fold of the foot line, open in place.
export type Fold = 'done' | 'lapsed' | 'decided'

export interface AreasState {
  me: string
  name: string
  status: Status
  // False until the first rows are held (the cache's, or the live read's).
  loaded: boolean
  rows: AreaRows
  // The current time, rounded down to the minute: an input to every view.
  now: number

  loc: Location
  lastArea: string | null
  // Focus, when the in-depth view was opened from it: Esc goes back up to it.
  up: Location | null
  sel: Sel | null
  target: Target | null
  drafts: Record<string, string>
  // Files in the box's draft pin the target (8.12.4).
  boxFiles: number
  // "New work here": what the pickers hold.
  startWith: { model: string | null; mode: string | null }

  // Lines said here the server has not confirmed, by session.
  sending: Record<string, Sending>
  // When this device saw a turn said and begin, by turn id: the strip's clock.
  turnTimes: Record<string, { said?: number; working?: number }>
  doing: Record<string, string>
  // Arrivals that wait behind "n new", by id.
  waiting: Record<string, true>
  hovering: boolean

  rail: boolean
  folds: Record<string, boolean>
  keysSheet: boolean
  toasts: Toast[]
  // The live regions: `said` politely, `alert` assertively.
  said: string
  alert: string

  // ---- derived from the rows and `now` ----
  // Areas in the person's order, archived ones left out.
  order: string[]
  areas: Record<string, AreaView>
  works: ReadonlyMap<string, WorkView>
  needs: NeedsView
  recent: Recent[]
}

export interface AreasOptions {
  source: AreasSource
  location: LocationPort
  // What the browser keeps (8.12.9), as one string.
  kept?: { get(): string | null; set(v: string): void }
  // Whether the window shows the sidebar and a column side by side; `home`
  // resolves to an area only then.
  wide?: () => boolean
  now?: () => number
}

const KEPT_V = 1
interface Kept {
  v: number
  lastArea: string | null
  target: Target | null
  drafts: Record<string, string>
  rail: boolean
  folds: Record<string, boolean>
}

const minute = (t: number) => Math.floor(t / 60_000) * 60_000

export type Areas = ReturnType<typeof createAreas>

export function createAreas(o: AreasOptions) {
  const { source } = o
  const me = source.principal.subject
  const clock = o.now ?? (() => Date.now())
  const wide = o.wide ?? (() => true)

  let kept: Partial<Kept> = {}
  try {
    const raw = o.kept?.get()
    const parsed = raw ? (JSON.parse(raw) as Partial<Kept>) : {}
    if (parsed.v === KEPT_V) kept = parsed
  } catch {
    // A value that does not parse is discarded.
  }

  const first = o.location.get()

  // ---- the views: every index and memo lives in this closure ----
  let ixFor: AreaRows | null = null
  let ix: Index | null = null
  const indexOf = (rows: AreaRows): Index => {
    if (ixFor !== rows || !ix) {
      ix = buildIndex(rows, me)
      ixFor = rows
    }
    return ix
  }
  const derive = (rows: AreaRows, now: number) => {
    const index = indexOf(rows)
    const v = { me, now }
    const works = new Map<string, WorkView>()
    for (const w of rows.work.values()) works.set(w.id, workView(rows, index, v, w))
    const areas: Record<string, AreaView> = {}
    for (const a of rows.area.values()) areas[a.id] = areaView(rows, index, v, a, works)
    const pref = rows.pref.get(`${me}:areaOrder`)?.value
    const wanted = Array.isArray(pref) ? (pref as string[]) : []
    const live = [...rows.area.values()].filter((a) => a.archivedAt === null && a.owner === me)
    const rank = (id: string) => {
      const i = wanted.indexOf(id)
      return i < 0 ? wanted.length : i
    }
    const order = live
      .sort((a, b) => rank(a.id) - rank(b.id) || Number(b.isDefault) - Number(a.isDefault) || (a.createdAt < b.createdAt ? -1 : 1))
      .map((a) => a.id)
    const recentPref = rows.pref.get(`${me}:recent`)?.value
    return {
      works,
      areas,
      order,
      needs: needsView(rows, index, v, works),
      recent: Array.isArray(recentPref) ? (recentPref as Recent[]) : [],
    }
  }

  const rows0 = applyDelta(emptyAreaRows(), { put: source.cached() })
  const now0 = minute(clock())
  const store: StoreApi<AreasState> = createStore<AreasState>(() => ({
    me,
    name: source.name,
    status: 'connecting',
    loaded: rows0.area.size > 0,
    rows: rows0,
    now: now0,
    loc: first.loc,
    lastArea: kept.lastArea ?? null,
    up: null,
    sel: null,
    target: kept.target ?? null,
    drafts: kept.drafts ?? {},
    boxFiles: 0,
    startWith: { model: null, mode: null },
    sending: {},
    turnTimes: {},
    doing: {},
    waiting: {},
    hovering: false,
    rail: kept.rail ?? false,
    folds: kept.folds ?? {},
    keysSheet: false,
    toasts: [],
    said: '',
    alert: '',
    ...derive(rows0, now0),
  }))
  const get = store.getState

  // Every write goes through here: the views follow the rows, and what the
  // browser keeps is written when it changed.
  const set = (patch: Partial<AreasState>) => {
    const s = get()
    const next = { ...patch }
    const rows = next.rows ?? s.rows
    const now = next.now ?? s.now
    if (rows !== s.rows || now !== s.now) Object.assign(next, derive(rows, now))
    store.setState(next)
    if ('lastArea' in patch || 'target' in patch || 'drafts' in patch || 'rail' in patch || 'folds' in patch) keep()
  }
  const keep = () => {
    const s = get()
    const k: Kept = { v: KEPT_V, lastArea: s.lastArea, target: s.target, drafts: s.drafts, rail: s.rail, folds: s.folds }
    try {
      o.kept?.set(JSON.stringify(k))
    } catch {
      // Storage full or forbidden: the choices last for this page.
    }
  }

  // ---- timers, all owned here ----
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (fn: () => void, wait: number) => {
    const t = setTimeout(() => {
      timers.delete(t)
      fn()
    }, wait)
    timers.add(t)
    return t
  }
  const cancel = (t: ReturnType<typeof setTimeout> | undefined) => {
    if (t === undefined) return
    clearTimeout(t)
    timers.delete(t)
  }
  let seenTimer: ReturnType<typeof setTimeout> | undefined
  let closed = false

  // An act sent to the source. A refusal says why, in a toast, where `undo`
  // takes back what was drawn ahead of it.
  const act = (p: Promise<void>, refused: string, undo?: () => void) => {
    p.catch((e: unknown) => {
      if (closed) return
      undo?.()
      const why = e instanceof Error && e.message ? `: ${e.message}` : ''
      toast({ text: `${refused}${why}` })
      set({ alert: `${refused}${why}` })
    })
  }
  const mutate = (name: string, args: Record<string, unknown>, refused: string, undo?: () => void) => act(source.mutate(name, args), refused, undo)

  // Rows drawn ahead of the feed. The feed's row, of a higher version, replaces each.
  const draw = (put: Row[]) => set({ rows: applyDelta(get().rows, { put }) })

  const toast = (t: Omit<Toast, 'id'>) => {
    const id = makeId('op')
    set({ toasts: [...get().toasts, { ...t, id }] })
    later(() => actions.dismissToast(id), TOAST_MS)
  }

  const openArea = (): string | null => {
    const s = get()
    return areaOfLocation(s.loc) ?? s.lastArea ?? s.order[0] ?? null
  }

  // The work of a harness ask, held on its session's row; null for an Org ask.
  const harnessWork = (s: AreasState, askId: string): string | null => {
    if (s.rows.ask.has(askId)) return null
    const n = s.needs.needs.find((x) => x.from === 'session' && x.ask.id === askId)
    return n?.from === 'session' ? (n.session.workId ?? null) : null
  }
  // On "Needs you", the row the selection steps to when the selected ask is answered.
  const nextOnNeeds = (s: AreasState, askId: string): Sel | null => {
    const order = viewOrder(s)
    const at = order.findIndex((x) => x.kind === 'ask' && x.id === askId)
    return at < 0 ? null : (order[at + 1] ?? order[at - 1] ?? null)
  }

  // The order the selection moves through: the open screen's groups, top to
  // bottom, as the views hold them. Never the DOM.
  const viewOrder = (s: AreasState): Sel[] => {
    const shown = (id: string) => !s.waiting[id]
    if (s.loc.screen === 'area') {
      const v = s.areas[s.loc.area]
      if (!v) return []
      return [
        ...v.needs.filter((n) => shown(n.ask.id)).map((n) => ({ kind: 'ask' as const, id: n.ask.id })),
        ...v.work.filter((w) => shown(w.work.id)).map((w) => ({ kind: 'work' as const, id: w.work.id })),
        ...v.made.filter((r) => shown(r.id)).map((r) => ({ kind: 'result' as const, id: r.id })),
      ]
    }
    if (s.loc.screen === 'needs')
      return [
        ...s.needs.needs.map((n) => ({ kind: 'ask' as const, id: n.ask.id })),
        ...s.needs.finished.map((w) => ({ kind: 'work' as const, id: w.work.id })),
      ]
    return []
  }

  const announce = (sel: Sel | null): string => {
    const s = get()
    if (!sel) return ''
    if (sel.kind === 'work') {
      const w = s.works.get(sel.id)
      return w ? `${workTitle(w.work)}, ${STATE_LABEL[w.state]}` : ''
    }
    if (sel.kind === 'ask') return s.rows.ask.get(sel.id)?.line ?? ''
    return s.rows.result.get(sel.id)?.title ?? ''
  }

  // The location, written in one place. `home` resolves, by replace, to the
  // area last open, else the first of the person's areas.
  const writeLoc = (loc: Location, replace: boolean) => {
    o.location.set(loc, { replace })
  }
  const resolveHome = () => {
    const s = get()
    if (s.loc.screen !== 'home' || !wide() || !s.loaded) return
    const area = (s.lastArea && s.rows.area.has(s.lastArea) ? s.lastArea : null) ?? s.order[0]
    if (!area) return
    enter({ screen: 'area', area }, true)
    if (first.start) actions.newWork()
  }
  // Arrive at a location: the selection and the target follow what it names.
  const enter = (loc: Location, replace: boolean) => {
    const s = get()
    const patch: Partial<AreasState> = { loc }
    if (loc.screen === 'sessions') patch.up = s.loc.screen === 'focus' ? s.loc : s.loc.screen === 'sessions' ? s.up : null
    else if (s.up) patch.up = null
    if (loc.screen === 'area') {
      const sel: Sel | null = loc.work ? { kind: 'work', id: loc.work } : null
      const stays = s.loc.screen === 'area' && s.loc.area === loc.area
      patch.lastArea = loc.area
      patch.sel = sel
      // Arriving with work named points the box at it; arriving at the area
      // alone keeps a target that is already in this area.
      const cur = stays || (s.target && targetArea(s.target, s.rows) === loc.area) ? s.target : null
      patch.target = sel ? targetOnSelect(cur, sel, s.rows, loc.area, s.boxFiles > 0) : validTarget(cur, s.rows, loc.area)
      if (!stays) patch.waiting = {}
    } else if (loc.screen === 'needs') {
      patch.sel = loc.ask ? { kind: 'ask', id: loc.ask } : null
    } else if (loc.screen !== 'home') {
      patch.sel = null
    }
    set(patch)
    writeLoc(loc, replace)
    if (loc.screen === 'area' && !(s.loc.screen === 'area' && s.loc.area === loc.area)) visit(loc.area)
    armSeen()
  }
  // `seen.set` for an area, each time its default screen is entered while the page is visible.
  const visit = (area: string) => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (!get().rows.area.has(area)) return
    void source.mutate('seen.set', { subject: area }).catch(() => {})
  }
  // A work that stays selected for a second is seen.
  const armSeen = () => {
    cancel(seenTimer)
    seenTimer = undefined
    const sel = get().sel
    if (!sel) return
    if (sel.kind !== 'work') return
    const id = sel.id
    seenTimer = later(() => {
      const now = get().sel
      if (now?.kind === 'work' && now.id === id) void source.mutate('seen.set', { subject: id }).catch(() => {})
    }, SEEN_AFTER_MS)
  }

  const admitAll = () => {
    if (Object.keys(get().waiting).length) set({ waiting: {} })
  }

  const say = (a: { to: 'area' | 'work'; area: string | null; work: string | null; session: string | null; text: string; ifBusy: 'steer' | 'queue' | 'interrupt'; turnId?: string }) => {
    const at = clock()
    const turnId = a.turnId ?? makeId('tn')
    // An area not used yet: its session's id is made here, and `area.open` comes first.
    // The area's row is not drawn ahead: a refused send must leave no session behind.
    const opens = !a.session
    const sid = a.session ?? opening[a.area ?? ''] ?? makeId('cs')
    if (opens && a.area) opening[a.area] = sid
    sentTo[sid] = { to: a.to, area: a.area, work: a.work }
    set({
      sending: { ...get().sending, [sid]: { turnId, session: sid, text: a.text, at, now: a.ifBusy === 'interrupt', failed: false } },
      turnTimes: { ...get().turnTimes, [turnId]: { said: at } },
    })
    if (a.work) {
      const recent = touchRecent(get().recent, a.work, 'said', new Date(at).toISOString())
      void source.mutate('pref.set', { key: 'recent', value: recent }).catch(() => {})
    }
    // Offline, the line is kept and sent when the connection is back.
    if (get().status === 'offline') return
    source.say({ session: sid, opens, area: a.area, work: a.work, turnId, text: a.text, ifBusy: a.ifBusy }).catch(() => {
      if (closed) return
      const cur = get().sending[sid]
      if (cur?.turnId !== turnId || get().status === 'offline') return
      set({ sending: { ...get().sending, [sid]: { ...cur, failed: true } }, alert: 'Your line could not be delivered.' })
    })
  }
  // The session ids made here for areas not used yet, by area.
  const opening: Record<string, string> = {}
  // What a pending line was said to, for a retry and for the return of the connection.
  const sentTo: Record<string, { to: 'area' | 'work'; area: string | null; work: string | null }> = {}
  const resend = (sid: string) => {
    const s = get()
    const pending = s.sending[sid]
    const row = s.rows.session.get(sid)
    const text = pending?.text ?? row?.lastExchange?.input
    if (!text) return
    const to = sentTo[sid] ?? {
      to: row?.workId ? ('work' as const) : ('area' as const),
      area: indexOf(s.rows).areaOfSession.get(sid) ?? null,
      work: row?.workId ?? null,
    }
    say({ ...to, session: row ? sid : null, text, ifBusy: pending?.now ? 'interrupt' : to.to === 'work' ? 'steer' : 'queue', turnId: pending?.failed ? undefined : pending?.turnId })
  }

  const startWork = (area: string, text: string): string => {
    const s = get()
    const at = clock()
    const session = makeId('cs')
    const work = workIdOf(session)
    const turnId = makeId('tn')
    const top = Math.min(0, ...(indexOf(s.rows).workByArea.get(area) ?? []).map((w) => w.position)) - 1
    const title = text.split('\n')[0].slice(0, 80)
    const sRow = newSessionRow({ id: session, title, owner: { id: me, name: source.name }, at, workId: work, model: s.startWith.model, mode: s.startWith.mode })
    const wRow = newWorkRow({ id: work, areaId: area, sessionId: session, title, by: me, at, position: top })
    draw([
      { ...sRow, status: 'starting', lastExchange: { turnId, input: text.slice(0, 300), by: me, reply: null, state: 'received' } },
      { ...wRow, aim: text.slice(0, 300) },
    ])
    set({ turnTimes: { ...get().turnTimes, [turnId]: { said: at } } })
    act(source.start({ area, session, turnId, text, settings: s.startWith }), 'The work could not be started', () =>
      set({ rows: applyDelta(get().rows, { gone: [{ kind: 'work', id: work }, { kind: 'session', id: session }] }) }),
    )
    return work
  }

  const actions = {
    store,
    get,
    me,
    source,

    // ---- where the person is ----

    // Enter a screen: a new history entry, so Back leaves it.
    go(loc: Location, opt: { replace?: boolean } = {}) {
      if (sameLocation(get().loc, loc)) return
      enter(loc, opt.replace ?? false)
      resolveHome()
    },
    openArea(area: string) {
      actions.go({ screen: 'area', area })
    },
    // Focus on the selected work, or on the work of the selected ask (Enter, `o`).
    focusSelected() {
      const s = get()
      if (!s.sel) return
      if (s.sel.kind === 'result') return actions.openResult(s.sel.id)
      const work = s.sel.kind === 'work' ? s.sel.id : (s.rows.ask.get(s.sel.id)?.workId ?? harnessWork(s, s.sel.id))
      if (work) {
        const recent = touchRecent(s.recent, work, 'focus', new Date(clock()).toISOString())
        void source.mutate('pref.set', { key: 'recent', value: recent }).catch(() => {})
        return actions.go({ screen: 'focus', work })
      }
      const area = s.rows.ask.get(s.sel.id)?.areaId
      if (area) actions.go({ screen: 'focus', area })
    },
    openResult(result: string | null) {
      const loc = { ...get().loc }
      if (result) loc.result = result
      else delete loc.result
      if (sameLocation(get().loc, loc)) return
      set({ loc })
      writeLoc(loc, !result)
    },
    // Leave focus, "Needs you" or the in-depth view for the default screen,
    // with the work that was in focus still selected and the box still on it.
    leave() {
      const s = get()
      if (s.loc.screen === 'sessions' && s.up) return actions.go(s.up)
      const work = s.loc.screen === 'focus' && 'work' in s.loc ? s.rows.work.get(s.loc.work) : undefined
      const area = work?.areaId ?? areaOfLocation(s.loc) ?? (s.lastArea && s.rows.area.has(s.lastArea) ? s.lastArea : s.order[0])
      if (!area) return actions.go({ screen: 'home' })
      actions.go(work ? { screen: 'area', area, work: work.id } : { screen: 'area', area })
    },

    // The in-depth view's acts on one session (`session.stop`, `.rename`,
    // `.delete`), and what it says in a toast.
    sessionAct(name: string, args: Record<string, unknown>, refused: string) {
      mutate(name, args, refused)
    },
    notify(text: string) {
      toast({ text })
    },

    // ---- the selection ----

    select(next: Sel | null) {
      const s = get()
      const area = openArea()
      const patch: Partial<AreasState> = { sel: next, said: announce(next) }
      // A harness ask is answered by its buttons; the box points at its work.
      const hw = next?.kind === 'ask' ? harnessWork(s, next.id) : null
      if (area) patch.target = targetOnSelect(s.target, hw ? { kind: 'work', id: hw } : next, s.rows, area, s.boxFiles > 0)
      let loc = s.loc
      if (s.loc.screen === 'area') {
        const { work: _was, ...rest } = s.loc
        void _was
        loc = next?.kind === 'work' ? { ...rest, work: next.id } : rest
      } else if (s.loc.screen === 'needs') {
        const { ask: _was, ...rest } = s.loc
        void _was
        loc = next?.kind === 'ask' ? { ...rest, ask: next.id } : rest
      }
      patch.loc = loc
      set(patch)
      // The selection never adds a history entry.
      writeLoc(loc, true)
      if (!next && !get().hovering) admitAll()
      armSeen()
    },
    move(by: 1 | -1) {
      const s = get()
      const order = viewOrder(s)
      if (!order.length) return
      const at = s.sel ? order.findIndex((x) => x.kind === s.sel?.kind && x.id === s.sel.id) : -1
      const to = at < 0 ? (by > 0 ? 0 : order.length - 1) : Math.max(0, Math.min(order.length - 1, at + by))
      if (to !== at) actions.select(order[to])
    },
    order: () => viewOrder(get()),

    // ---- the box ----

    setDraft(key: string, text: string) {
      if ((get().drafts[key] ?? '') === text) return
      const drafts = { ...get().drafts }
      if (text) drafts[key] = text
      else delete drafts[key]
      set({ drafts })
    },
    setBoxFiles(n: number) {
      set({ boxFiles: n })
    },
    // The target, as the box shows it: what is held, made valid for the open area.
    target(): Target | null {
      const s = get()
      const area = openArea()
      return area ? validTarget(s.target, s.rows, area) : null
    },
    // The chip's ×, or Backspace in an empty box. True when the target moved.
    clearTarget(): boolean {
      const s = get()
      const area = openArea()
      const cur = actions.target()
      if (!cur || !area || s.boxFiles > 0) return false
      const next = stepBack(cur, s.rows, area)
      if (sameTarget(cur, next)) return false
      // The selection follows the step: from an ask to its work, from work to nothing.
      const sel: Sel | null = next.to === 'work' && targetArea(next, s.rows) === area ? { kind: 'work', id: next.work } : null
      set({ target: next, sel: cur.to === 'new' ? s.sel : sel })
      if (!sel && !get().hovering) admitAll()
      return true
    },
    // Take one of the box's suggestions as the target. Nothing navigates;
    // work in another area clears the selection, and the chip names both.
    takeSuggestion(work: string) {
      const s = get()
      if (s.boxFiles > 0) return
      const row = s.rows.work.get(work)
      if (!row) return
      const here = row.areaId === openArea() && s.loc.screen === 'area'
      set({ target: { to: 'work', work }, sel: here ? { kind: 'work', id: work } : null, said: `Talking to ${workTitle(row)}` })
    },
    // "New work here" (`n`, or the header's menu).
    newWork() {
      const area = openArea()
      if (!area || get().boxFiles > 0) return
      set({ target: { to: 'new', area } })
    },
    // Esc in "new work here": the box returns to what it pointed at.
    leaveNew() {
      const s = get()
      const area = openArea()
      if (s.target?.to !== 'new' || !area) return
      set({ target: targetOnSelect(null, s.sel, s.rows, area, false) })
    },
    setStartWith(patch: Partial<AreasState['startWith']>) {
      set({ startWith: { ...get().startWith, ...patch } })
    },
    // Enter in the box; `now` is ⌘⏎. Every send from this view goes through here.
    send(opt: { now?: boolean } = {}): boolean {
      const s = get()
      const text = (s.drafts[BOX_DRAFT] ?? '').trim()
      const target = actions.target()
      if (!text || !target) return false
      const plan = sendPlan(target, s.rows, !!opt.now)
      actions.setDraft(BOX_DRAFT, '')
      if (plan.kind === 'answer') {
        // A typed answer picks no option and runs no change an option carries.
        actions.answer(plan.ask, { text }, text)
      } else if (plan.kind === 'start') {
        const work = startWork(plan.area, text)
        const here = get().loc.screen === 'area' && areaOfLocation(get().loc) === plan.area
        set({ target: { to: 'work', work }, sel: here ? { kind: 'work', id: work } : get().sel })
        if (here) writeLoc(get().loc, true)
      } else {
        say({ ...plan, text })
      }
      return true
    },
    // "Send now" on a line queued behind what an area's session is doing.
    sendNow(session: string) {
      const s = get()
      const row = s.rows.session.get(session)
      const ex = row?.lastExchange
      if (!row || !ex) return
      const index = indexOf(s.rows)
      const area = index.areaOfSession.get(session) ?? null
      say({ to: row.workId ? 'work' : 'area', area, work: row.workId ?? null, session, text: ex.input, ifBusy: 'interrupt', turnId: ex.turnId })
    },
    // Retry a line that could not be delivered: the same words, to the same session.
    retry(session: string) {
      resend(session)
    },
    // The session a target's words go to: the row's, or the id made here for an area not used yet.
    sessionOf(t: Target | null): string | null {
      if (!t) return null
      return targetSession(t, get().rows) ?? (t.to === 'area' ? (opening[t.area] ?? null) : null)
    },
    // "Not this?": put the line of a turn where it belongs. The target does not move.
    correct(a: { session: string; turnId: string }, to: { work: string } | { newIn: string } | { area: string }) {
      const s = get()
      const text = s.rows.session.get(a.session)?.lastExchange?.input
      if (!text) return
      const ops = (indexOf(s.rows).opsByCause.get(causeKey(a.session, a.turnId)) ?? []).filter((op) => !op.undoneBy)
      const started = ops.find((op) => String(op.name) === 'work.start')
      if ('area' in to) {
        // Work the line started is moved there; otherwise the line is said to that area.
        if (started?.workId) {
          const work = s.rows.work.get(started.workId)
          if (work) draw([{ ...work, areaId: to.area }])
          mutate('work.move', { work: started.workId, areaId: to.area }, 'The work could not be moved', () => work && draw([work]))
          toast({ text: `Moved to ${s.rows.area.get(to.area)?.name ?? 'the other area'}` })
        } else {
          say({ to: 'area', area: to.area, work: null, session: s.rows.area.get(to.area)?.sessionId ?? null, text, ifBusy: 'queue' })
        }
        return
      }
      if (started) mutate('undo', { op: started.id }, 'That could not be undone')
      if ('work' in to) {
        const work = s.rows.work.get(to.work)
        if (work) say({ to: 'work', area: work.areaId, work: work.id, session: work.sessionId, text, ifBusy: 'steer' })
      } else {
        startWork(to.newIn, text)
      }
    },

    // ---- asks ----

    // Answer an Org ask. The answer is sent at once: the ask is drawn answered, then `ask.answer`.
    answer(askId: string, answer: AskAnswer, label?: string) {
      const s = get()
      const ask = s.rows.ask.get(askId)
      if (!ask || ask.state !== 'open') return
      const words = label ?? askButtons(ask).find((b) => b.id === answer.choice)?.label ?? answer.text ?? 'Answered'
      const iso = new Date(clock()).toISOString()
      const patch: Partial<AreasState> = {
        rows: applyDelta(s.rows, { put: [{ ...ask, state: 'answered', answer, answeredBy: me, closedAt: iso }] }),
        said: `Answered: ${words}.`,
      }
      // The box no longer answers an ask that has its answer, and the selection leaves it.
      const area = openArea()
      if (s.target?.to === 'ask' && s.target.ask === askId && area) patch.target = stepBack(s.target, s.rows, area)
      const wasSel = s.sel?.kind === 'ask' && s.sel.id === askId
      // On "Needs you" the selection steps to the next ask, so `1` answers the next.
      const next = s.loc.screen === 'needs' ? nextOnNeeds(s, askId) : undefined
      set(patch)
      if (wasSel && next !== undefined) actions.select(next)
      else if (wasSel) actions.select(ask.workId && s.loc.screen === 'area' && s.rows.work.get(ask.workId)?.areaId === area ? { kind: 'work', id: ask.workId } : null)
      mutate('ask.answer', { ask: askId, answer }, 'The answer was not taken', () => draw([ask]))
      if (ask.workId) void source.mutate('seen.set', { subject: ask.workId }).catch(() => {})
    },

    // Answer a harness ask of a session (an approval, a plan, a question);
    // `answer` null dismisses it. Drawn closed at once, then sent.
    answerSession(session: string, askId: string, answer: Answer | null): Promise<void> {
      const s = get()
      const row = s.rows.session.get(session)
      const ask = row?.asks.find((a) => a.id === askId)
      if (!row || !ask || ask.status !== 'open') return Promise.resolve()
      const iso = new Date(clock()).toISOString()
      const closed = { ...ask, status: answer ? ('answered' as const) : ('dismissed' as const), answer, closedAt: iso }
      const wasSel = s.sel?.kind === 'ask' && s.sel.id === askId
      const next = wasSel && s.loc.screen === 'needs' ? nextOnNeeds(s, askId) : null
      draw([{ ...row, asks: row.asks.map((a) => (a.id === askId ? closed : a)) }])
      set({ said: answer ? 'Answered.' : 'Dismissed.' })
      if (wasSel) actions.select(next)
      const p = source.answerSession ? source.answerSession({ session, ask: askId, answer }) : Promise.reject(new Error('not available here'))
      act(p, 'The answer was not taken', () => draw([row]))
      return p.catch(() => {})
    },
    // A secret a session asked for. Nothing is drawn ahead: the form says
    // "Saving…" until the session's row returns with the ask closed.
    setSecret(session: string, name: string, secret: { value: string; file: boolean }): Promise<void> {
      if (!source.setSecret) return Promise.reject(new Error('not available here'))
      return source.setSecret({ session, name, ...secret })
    },
    // A `provide` ask answered with a file: uploaded to the session that
    // asked, then the answer carries it, with its name as the words shown.
    async answerFile(askId: string, file: File): Promise<void> {
      const ask = get().rows.ask.get(askId)
      if (!ask || ask.state !== 'open') return
      const attachment = source.attach ? await source.attach({ session: ask.sessionId, file }) : null
      if (!attachment) throw new Error('Files cannot be sent from here')
      actions.answer(askId, { attachment, text: file.name }, file.name)
    },

    // ---- work ----

    // Done: confirms finished work (`e`). Nothing on open work.
    done(workId: string): boolean {
      const s = get()
      const v = s.works.get(workId)
      if (!v || v.state !== 'finished') return false
      const before = v.work
      const ended: WorkRow = { ...before, endedAt: new Date(clock()).toISOString(), endedAs: 'done' }
      // The selection steps to the next row, so a second `e` confirms the next.
      const order = viewOrder(s)
      const at = order.findIndex((x) => x.kind === 'work' && x.id === workId)
      const wasSel = s.sel?.kind === 'work' && s.sel.id === workId
      draw([ended])
      if (wasSel) actions.select(order[at + 1] ?? order[at - 1] ?? null)
      mutate('work.end', { work: workId, as: 'done' }, `'${workTitle(before)}' could not be marked done`, () => draw([before]))
      toast({
        text: `Done: ${workTitle(before)}`,
        action: {
          label: 'Undo',
          run: () => {
            draw([{ ...before }])
            mutate('work.reopen', { work: workId, undo: true }, 'That could not be undone')
          },
        },
      })
      return true
    },
    // Rename a piece of work (double-click its title in focus): drawn at once, then `work.rename`.
    rename(workId: string, title: string) {
      const w = get().rows.work.get(workId)
      const t = title.trim().slice(0, 120)
      if (!w || !t || t === w.title) return
      draw([{ ...w, title: t, titleBy: me }])
      mutate('work.rename', { work: workId, title: t }, 'The work could not be renamed', () => draw([w]))
    },
    // "Done, all" on "Needs you": every finished piece confirmed, one Undo for them all.
    doneAll(workIds: string[]) {
      const s = get()
      const before = workIds.map((id) => s.works.get(id)).filter((v) => v?.state === 'finished').map((v) => v!.work)
      if (!before.length) return
      const iso = new Date(clock()).toISOString()
      if (s.sel?.kind === 'work' && before.some((w) => w.id === s.sel?.id)) actions.select(null)
      draw(before.map((w) => ({ ...w, endedAt: iso, endedAs: 'done' as const })))
      for (const w of before) mutate('work.end', { work: w.id, as: 'done' }, `'${workTitle(w)}' could not be marked done`, () => draw([w]))
      toast({
        text: before.length === 1 ? `Done: ${workTitle(before[0])}` : `Done: ${before.length} pieces of work`,
        action: {
          label: 'Undo',
          run: () => {
            draw(before.map((w) => ({ ...w })))
            for (const w of before) mutate('work.reopen', { work: w.id, undo: true }, 'That could not be undone')
          },
        },
      })
    },
    reopen(workId: string) {
      const w = get().rows.work.get(workId)
      if (!w) return
      draw([{ ...w, endedAt: null, endedAs: null, lapsedAt: null }])
      mutate('work.reopen', { work: workId }, `'${workTitle(w)}' could not be reopened`, () => draw([w]))
    },
    keep(workId: string) {
      const w = get().rows.work.get(workId)
      if (!w) return
      draw([{ ...w, keep: true, lapsedAt: null }])
      mutate('work.keep', { work: workId, keep: true }, 'That could not be kept', () => draw([w]))
    },
    drop(workId: string) {
      const w = get().rows.work.get(workId)
      if (!w) return
      const s = get()
      draw([{ ...w, endedAt: new Date(clock()).toISOString(), endedAs: 'dropped' }])
      if (s.sel?.kind === 'work' && s.sel.id === workId) actions.select(null)
      mutate('work.end', { work: workId, as: 'dropped' }, `'${workTitle(w)}' could not be dropped`, () => draw([w]))
      toast({
        text: `Dropped: ${workTitle(w)}`,
        action: {
          label: 'Undo',
          run: () => {
            draw([{ ...w }])
            mutate('work.reopen', { work: workId, undo: true }, 'That could not be undone')
          },
        },
      })
    },
    // Undo an op: nothing is drawn ahead; the rows return from the feed.
    undo(opId: string) {
      mutate('undo', { op: opId }, 'That could not be undone')
    },
    // `z`: the newest toast's Undo.
    undoLast(): boolean {
      const t = [...get().toasts].reverse().find((x) => x.action)
      if (!t?.action) return false
      t.action.run()
      actions.dismissToast(t.id)
      return true
    },
    markAllSeen(area: string) {
      const v = get().areas[area]
      if (!v) return
      for (const subject of [area, ...v.work.filter((w) => w.changed).map((w) => w.work.id)])
        void source.mutate('seen.set', { subject, all: true }).catch(() => {})
    },

    // ---- areas ----

    // "+ New area": the area is drawn at once and opened.
    newArea(name: string) {
      const title = name.trim().slice(0, 80)
      if (!title) return
      const id = `ar_${makeId('op').slice(3)}`
      const iso = new Date(clock()).toISOString()
      draw([
        {
          kind: 'area',
          id,
          version: 0,
          owner: me,
          name: title,
          heldTo: null,
          instructions: '',
          nameBy: me,
          heldBy: null,
          sessionId: null,
          isDefault: false,
          archivedAt: null,
          createdAt: iso,
        },
      ])
      mutate('area.create', { id, name: title }, `'${title}' could not be made`, () =>
        set({ rows: applyDelta(get().rows, { gone: [{ kind: 'area', id }] }) }),
      )
      actions.go({ screen: 'area', area: id })
    },
    // "Move up" and "Move down": the order is the person's own (`pref.set`).
    moveArea(area: string, by: 1 | -1) {
      const order = [...get().order]
      const at = order.indexOf(area)
      const to = at + by
      if (at < 0 || to < 0 || to >= order.length) return
      order.splice(at, 1)
      order.splice(to, 0, area)
      const was = get().rows.pref.get(`${me}:areaOrder`)
      draw([{ kind: 'pref', id: `${me}:areaOrder`, version: was?.version ?? 0, member: me, key: 'areaOrder', value: order }])
      mutate('pref.set', { key: 'areaOrder', value: order }, 'The order could not be saved', () => was && draw([was]))
    },

    // ---- chrome ----

    toggleRail() {
      set({ rail: !get().rail })
    },
    toggleFold(key: string) {
      set({ folds: { ...get().folds, [key]: !get().folds[key] } })
    },
    setKeysSheet(on: boolean) {
      set({ keysSheet: on })
    },
    dismissToast(id: string) {
      if (get().toasts.some((t) => t.id === id)) set({ toasts: get().toasts.filter((t) => t.id !== id) })
    },
    // The pointer is over a list: arrivals wait behind "n new".
    setHover(on: boolean) {
      if (get().hovering === on) return
      set({ hovering: on })
      if (!on && !get().sel) admitAll()
    },
    // A click on "n new".
    admit(ids?: string[]) {
      if (!ids) return admitAll()
      const waiting = { ...get().waiting }
      for (const id of ids) delete waiting[id]
      set({ waiting })
    },
    // Esc, one step: the first that applies. True when it took the key.
    esc(): boolean {
      const s = get()
      if (s.keysSheet) return (actions.setKeysSheet(false), true)
      if (s.loc.result) return (actions.openResult(null), true)
      if (s.target?.to === 'new') return (actions.leaveNew(), true)
      if (s.sel) return (actions.select(null), true)
      // The in-depth view closes its open session before it is left.
      if (s.loc.screen === 'sessions' && s.loc.session) return (actions.go({ screen: 'sessions', filter: s.loc.filter }), true)
      if (s.loc.screen === 'focus' || s.loc.screen === 'needs' || s.loc.screen === 'sessions' || s.loc.screen === 'settings')
        return (actions.leave(), true)
      return false
    },

    // ---- what arrives: rows, the tick, the connection. None of these
    // touches the selection, the target or the location. ----

    apply(delta: Delta) {
      const s = get()
      const rows = applyDelta(s.rows, delta)
      if (rows === s.rows) return
      const patch: Partial<AreasState> = { rows, loaded: s.loaded || rows.area.size > 0 }
      // A line is confirmed once its session's row carries its turn.
      let sending = s.sending
      let turnTimes = s.turnTimes
      for (const row of delta.put ?? []) {
        if (row.kind !== 'session') continue
        const ex = row.lastExchange
        if (!ex) continue
        if (sending[row.id]?.turnId === ex.turnId) {
          sending = { ...sending }
          delete sending[row.id]
        }
        if (ex.state === 'working' && !turnTimes[ex.turnId]?.working)
          turnTimes = { ...turnTimes, [ex.turnId]: { ...turnTimes[ex.turnId], working: clock() } }
      }
      if (sending !== s.sending) patch.sending = sending
      if (turnTimes !== s.turnTimes) patch.turnTimes = turnTimes
      // While a row is selected or the pointer is over a list, what is new waits.
      if (s.loaded && (s.sel || s.hovering)) {
        let waiting = s.waiting
        for (const row of delta.put ?? []) {
          const fresh =
            (row.kind === 'work' && !s.rows.work.has(row.id)) ||
            (row.kind === 'ask' && !s.rows.ask.has(row.id)) ||
            (row.kind === 'result' && !s.rows.result.has(row.id))
          if (fresh) waiting = { ...waiting, [row.id]: true }
        }
        if (waiting !== s.waiting) patch.waiting = waiting
      }
      // The reply's first line, announced politely when it arrives.
      for (const row of delta.put ?? []) {
        if (row.kind !== 'session' || row.lastExchange?.state !== 'replied') continue
        const was = s.rows.session.get(row.id)?.lastExchange
        if (was?.turnId === row.lastExchange.turnId && was.state === 'replied') continue
        if (row.lastExchange.reply) patch.said = row.lastExchange.reply
      }
      set(patch)
      // The first rows: `home` can now resolve (by replace, as arriving does).
      if (!s.loaded && get().loaded) resolveHome()
    },
    setStatus(status: Status) {
      const was = get().status
      if (was === status) return
      set({ status, ...(status === 'outdated' ? { alert: 'This page is out of date. Reload to continue.' } : {}) })
      // Back online: what was said meanwhile is sent, with the turn ids it was given.
      if (was === 'offline' && status === 'online') for (const [sid, p] of Object.entries(get().sending)) if (!p.failed) resend(sid)
    },
    setDoing(session: string, what: string | null) {
      const doing = { ...get().doing }
      if (what) doing[session] = what
      else delete doing[session]
      set({ doing })
    },
    tick() {
      const now = minute(clock())
      if (now !== get().now) set({ now })
    },

    close() {
      closed = true
      stop()
      offLoc()
      clearInterval(ticker)
      for (const t of timers) clearTimeout(t)
      timers.clear()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onHide)
      }
    },
  }

  // Back and Forward: the location is the person's; the selection follows it.
  const offLoc = o.location.onChange((loc) => {
    const s = get()
    const patch: Partial<AreasState> = { loc }
    if (loc.screen === 'area') {
      patch.lastArea = loc.area
      patch.sel = loc.work ? { kind: 'work', id: loc.work } : null
      patch.target = targetOnSelect(
        s.target && targetArea(s.target, s.rows) === loc.area ? s.target : null,
        patch.sel,
        s.rows,
        loc.area,
        s.boxFiles > 0,
      )
    } else if (loc.screen === 'needs') patch.sel = loc.ask ? { kind: 'ask', id: loc.ask } : null
    set(patch)
    resolveHome()
  })

  const onHide = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') actions.tick()
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onHide)
  }
  const ticker = setInterval(() => actions.tick(), 10_000)

  // Arriving: the location's own selection and target, then `home`.
  if (first.loc.screen === 'area') {
    const sel: Sel | null = first.loc.work ? { kind: 'work', id: first.loc.work } : null
    const cur = get().target
    const mine = cur && targetArea(cur, get().rows) === first.loc.area ? cur : null
    set({
      lastArea: first.loc.area,
      sel,
      target: sel ? { to: 'work', work: sel.id } : (mine ?? { to: 'area', area: first.loc.area }),
    })
    visit(first.loc.area)
  } else if (first.loc.screen === 'needs' && first.loc.ask) {
    set({ sel: { kind: 'ask', id: first.loc.ask } })
  }
  resolveHome()

  const stop = source.open({
    delta: (d) => !closed && actions.apply(d),
    status: (st) => !closed && actions.setStatus(st),
    doing: (sid, what) => !closed && actions.setDoing(sid, what),
  })

  return actions
}
