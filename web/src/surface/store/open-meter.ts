// How long a thread takes to open (work 184): the click, or the page's own
// load, → the conversation painted. One `app.open` per thread opened, to the
// same `POST /telemetry` as the turns' times (hot-path.ts), with times and
// the session's id only. A person who left before it was painted is reported
// as such: the slowest opens are the ones nobody waits for.
//
// Only a page visible throughout is measured. A thread just started here is
// not an open, nor is one that is not there.

export interface AppOpen {
  session: string
  shownMs: number
  // This page had the conversation already.
  held: boolean
  // Timed from the page's navigation, not from a click.
  pageLoad: boolean
  // The person went elsewhere before it was painted: `shownMs` is how long they stayed.
  left: boolean
}

export interface OpenMeterDeps {
  now(): number
  afterPaint(fn: () => void): void
  visible(): boolean
  // The conversation is there to paint; `gone`: it will never be.
  state(sid: string): 'loaded' | 'waiting' | 'gone'
  report(o: AppOpen): void
}

export function openMeter(d: OpenMeterDeps) {
  let at: string | null = null
  let open: { sid: string; from: number; held: boolean; pageLoad: boolean; painting: boolean } | null = null

  const report = (left: boolean) => {
    const o = open
    open = null
    if (o) d.report({ session: o.sid, shownMs: Math.max(0, Math.round(d.now() - o.from)), held: o.held, pageLoad: o.pageLoad, left })
  }
  // The store changed: the conversation may be there now.
  const changed = () => {
    const o = open
    if (!o || o.painting) return
    const s = d.state(o.sid)
    if (s === 'gone') open = null
    else if (s === 'loaded') {
      o.painting = true
      d.afterPaint(() => {
        if (open === o) report(false)
      })
    }
  }
  return {
    // The page is at this thread now (null: at none). `from`: the page's navigation, when that opened it;
    // `started`: the thread was just started here.
    at(sid: string | null, opt?: { from?: number; started?: boolean }) {
      if (sid === at) return
      at = sid
      if (open) report(true)
      if (!sid || opt?.started || !d.visible()) return
      open = { sid, from: opt?.from ?? d.now(), held: d.state(sid) === 'loaded', pageLoad: opt?.from !== undefined, painting: false }
      changed()
    },
    changed,
    // The page was hidden or shown: what was being timed is no longer.
    visibilityChanged() {
      open = null
    },
  }
}

// The fact `POST /telemetry` takes. Its keys are the service's table (services/managed-agents/src/telemetry/app-turn.ts).
export const appOpenFact = (o: AppOpen) => ({
  name: 'app.open' as const,
  data: { session_id: o.session, shown_ms: o.shownMs, held: Number(o.held), page_load: Number(o.pageLoad), left: Number(o.left) },
})

let first = true
// When the page's navigation began, for the first surface of a page loaded at the surface's own address; undefined for
// one reached from another page of the dashboard.
export function navigationStart(): number | undefined {
  if (!first || typeof performance === 'undefined' || typeof location === 'undefined') return undefined
  first = false
  const nav = performance.getEntriesByType?.('navigation')[0]
  if (!nav) return undefined
  try {
    const section = (path: string) => path.split('/')[1]
    return section(new URL(nav.name).pathname) === section(location.pathname) ? performance.timeOrigin : undefined
  } catch {
    return undefined
  }
}
