// How the work app's own load looks (work 178, 184): one `app.load` per page
// load, every time in ms from the page's navigation. Where the placeholders
// were and how long, by what each was waiting on, and when the shell, the
// list and the open thread were painted. Numbers only, to `POST /telemetry`
// (surface-store.ts sends it); nothing is kept on the device.
//
// The placeholder's wait is the component that drew it:
//   me       ProtectedRoute: `/me`, with nobody held on this device
//   home     `/` deciding where to land (managed-agents/Home.tsx)
//   chunk    the work page's code (Work.tsx, a route's Suspense)
//   host     the principal and the host's code (surface/web.tsx)
//   surface  the surface being made (Surface.tsx)
//   list     the list's own bars: no rows held, the server not answered
//
// Only a load seen throughout is reported: a page hidden at any time before it
// ends is not, nor one that leaves the work app first.

export const LOAD_WAITS = [
  'me',
  'home',
  'chunk',
  'host',
  'surface',
  'list',
] as const
export type LoadWait = (typeof LOAD_WAITS)[number]

export interface AppLoad {
  // Navigation → each wait's placeholders gone, summed over the times it showed.
  waits: Record<LoadWait, number>
  // Navigation → first and last placeholder off screen (0 when none showed).
  placeholderMs: number
  scriptMs: number
  meMs: number
  meHeld: boolean
  shellMs: number
  listMs: number
  listHeld: boolean
  // Navigation → the open thread painted; null: no thread was open, or it was gone.
  threadMs: number | null
  threadHeld: boolean
  reload: boolean
  // The entry script was taken from the browser's cache.
  entryCached: boolean
}

export interface LoadMeterDeps {
  now(): number
  afterPaint(fn: () => void): void
  report(l: AppLoad): void
}

export function loadMeter(d: LoadMeterDeps) {
  let over = false
  const waits = Object.fromEntries(LOAD_WAITS.map((w) => [w, 0])) as Record<
    LoadWait,
    number
  >
  const showing = new Map<LoadWait, { n: number; since: number }>()
  let placeholderEnd = 0
  let me: { ms: number; held: boolean } | null = null
  let shell: number | null = null
  let list: { ms: number; held: boolean } | null = null
  // undefined: not known yet.
  let thread: { ms: number; held: boolean } | null | undefined
  let facts = { scriptMs: 0, reload: false, entryCached: false }

  // Paints asked for and not yet had.
  let inflight = 0
  const end = () => {
    if (
      over ||
      inflight ||
      shell === null ||
      list === null ||
      thread === undefined ||
      showing.size
    )
      return
    over = true
    d.report({
      waits: { ...waits },
      placeholderMs: Math.round(placeholderEnd),
      ...facts,
      meMs: Math.round(me?.ms ?? 0),
      meHeld: me?.held ?? false,
      shellMs: Math.round(shell),
      listMs: Math.round(list.ms),
      listHeld: list.held,
      threadMs: thread ? Math.round(thread.ms) : null,
      threadHeld: thread?.held ?? false,
    })
  }
  // A moment painted: the next frame's time.
  const painted = (fn: (at: number) => void) => {
    inflight++
    d.afterPaint(() => {
      inflight--
      if (over) return
      fn(d.now())
      end()
    })
  }

  return {
    page(f: { scriptMs: number; reload: boolean; entryCached: boolean }) {
      facts = {
        scriptMs: Math.round(f.scriptMs),
        reload: f.reload,
        entryCached: f.entryCached,
      }
    },
    // A placeholder waiting on `w` is on screen; the function returned takes it off.
    placeholder(w: LoadWait): () => void {
      if (over) return () => {}
      const s = showing.get(w) ?? { n: 0, since: d.now() }
      s.n++
      showing.set(w, s)
      let done = false
      return () => {
        if (done || over) return
        done = true
        if (--s.n > 0) return
        showing.delete(w)
        // Its last frame is the one before the next paint.
        painted((at) => {
          waits[w] += at - s.since
          placeholderEnd = Math.max(placeholderEnd, at)
        })
      }
    },
    me(held: boolean) {
      if (!over && !me) me = { ms: d.now(), held }
    },
    shell() {
      if (shell === null) painted((at) => (shell ??= at))
    },
    list(held: boolean) {
      if (list === null) painted((at) => (list ??= { ms: at, held }))
    },
    // The open thread painted, at `ms` from navigation (the open meter's time), or none to wait for.
    thread(t: { ms: number; held: boolean } | null) {
      if (over || thread !== undefined) return
      thread = t
      end()
    },
    // The page was hidden or left the work app: this load is not one a person watched.
    abandon() {
      over = true
    },
  }
}

// Times are from the page's navigation: performance.now(), whose origin it is.
const now = () => (typeof performance === 'undefined' ? 0 : performance.now())

export const appLoadFact = (l: AppLoad, session: string | null) => ({
  name: 'app.load' as const,
  data: {
    ...(session ? { session_id: session } : {}),
    placeholder_ms: l.placeholderMs,
    ...Object.fromEntries(
      LOAD_WAITS.map((w) => [`wait_${w}_ms`, Math.round(l.waits[w])]),
    ),
    script_ms: l.scriptMs,
    me_ms: l.meMs,
    me_held: Number(l.meHeld),
    shell_ms: l.shellMs,
    list_ms: l.listMs,
    list_held: Number(l.listHeld),
    ...(l.threadMs !== null
      ? { thread_ms: l.threadMs, thread_held: Number(l.threadHeld) }
      : {}),
    reload: Number(l.reload),
    entry_cached: Number(l.entryCached),
  },
})

// The page's one meter. It reports through `send`, which the surface sets once it can reach the API.
let pending: AppLoad | null = null
let send: ((l: AppLoad) => void) | null = null
export const pageLoad = loadMeter({
  now,
  afterPaint: (fn) =>
    void (typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => fn())
      : setTimeout(fn, 0)),
  report: (l) => (send ? send(l) : (pending = l)),
})

export function sendLoadWith(fn: (l: AppLoad) => void) {
  send = fn
  if (pending) fn(pending)
  pending = null
}

/** Called by the entry script, before the first render. */
export function startLoadMeter() {
  if (typeof document === 'undefined' || typeof performance === 'undefined')
    return
  if (document.visibilityState !== 'visible') return pageLoad.abandon()
  const hidden = () =>
    document.visibilityState === 'hidden' && pageLoad.abandon()
  document.addEventListener('visibilitychange', hidden)
  const nav = performance.getEntriesByType?.('navigation')[0] as
    | PerformanceNavigationTiming
    | undefined
  const entry = document.querySelector<HTMLScriptElement>(
    'script[type="module"][src]',
  )?.src
  const res = entry
    ? (performance.getEntriesByName(entry)[0] as
        | PerformanceResourceTiming
        | undefined)
    : undefined
  pageLoad.page({
    scriptMs: now(),
    reload: nav?.type === 'reload',
    // transferSize 0 with a body: from the cache (or not reported cross-origin, which ours is not).
    entryCached: !!res && res.transferSize === 0 && res.decodedBodySize > 0,
  })
}
