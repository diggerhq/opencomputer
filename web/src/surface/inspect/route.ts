// Inspect's address (work 026, 4.4): its own page under the work surface's
// base, deep-linkable to a thread, a tab, and a seq or a tool call in it.
//
//   <base>/inspect                       the list, the latest thread open
//   <base>/inspect/<thread>              that thread's transcript
//   ?tab=setup|computer                  another tab
//   ?seq=<n> | ?call=<callId>            a line of the transcript
//
// `fake` (the demo's switch) stays on every address.

export const TABS = ['transcript', 'setup', 'computer'] as const
export type Tab = (typeof TABS)[number]

export type InspectRoute = {
  thread: string | null
  tab: Tab
  seq: number | null
  call: string | null
}

export const inspectBase = (base: string) => `${base}/inspect`

export function isInspect(base: string, pathname: string): boolean {
  const at = inspectBase(base)
  return pathname === at || pathname.startsWith(`${at}/`)
}

export function readRoute(
  base: string,
  pathname: string,
  search: string,
): InspectRoute {
  const rest = isInspect(base, pathname)
    ? pathname.slice(inspectBase(base).length)
    : ''
  const id = rest.split('/')[1]
  const q = new URLSearchParams(search)
  const tab = q.get('tab')
  const seq = Number(q.get('seq'))
  return {
    thread: id ? decodeURIComponent(id) : null,
    tab: (TABS as readonly string[]).includes(tab ?? '')
      ? (tab as Tab)
      : 'transcript',
    seq: Number.isSafeInteger(seq) && seq > 0 ? seq : null,
    call: q.get('call') || null,
  }
}

export function writeRoute(base: string, r: InspectRoute, search = ''): string {
  const q = new URLSearchParams()
  const fake = new URLSearchParams(search).get('fake')
  if (fake !== null) q.set('fake', fake)
  if (r.tab !== 'transcript') q.set('tab', r.tab)
  if (r.seq !== null) q.set('seq', String(r.seq))
  else if (r.call) q.set('call', r.call)
  const qs = q.toString()
  const path = r.thread
    ? `${inspectBase(base)}/${encodeURIComponent(r.thread)}`
    : inspectBase(base)
  return `${path}${qs ? `?${qs}` : ''}`
}

// The page's own moves are not the browser's: the web tab listens for this as
// well as `popstate` to switch between the surface and Inspect.
export const ROUTE_EVENT = 'oc:route'

/** Inspect's entry the app pushed: Escape goes back to it. */
type Entered = { inspectFrom: string }
const entered = (s: unknown): s is Entered =>
  typeof s === 'object' &&
  s !== null &&
  typeof (s as Entered).inspectFrom === 'string'

/** Opens Inspect from the app, on `thread` when one is open, at a line of it when one is named. */
export function openInspect(
  base: string,
  thread: string | null,
  at?: { seq?: number | null; call?: string | null },
): void {
  const from = location.pathname + location.search
  const url = writeRoute(
    base,
    {
      thread,
      tab: 'transcript',
      seq: at?.call ? null : (at?.seq ?? null),
      call: at?.call ?? null,
    },
    location.search,
  )
  history.pushState({ inspectFrom: from } satisfies Entered, '', url)
  dispatchEvent(new Event(ROUTE_EVENT))
}

/** A move inside Inspect: the same history entry, so Escape still goes back. */
export function moveInspect(base: string, r: InspectRoute): void {
  const url = writeRoute(base, r, location.search)
  if (url === location.pathname + location.search) return
  history.replaceState(history.state, '', url)
}

/** Back to where the person was: the app's entry, or the app's start. */
export function leaveInspect(base: string): void {
  if (entered(history.state)) {
    history.back()
    return
  }
  const fake = new URLSearchParams(location.search).get('fake')
  history.pushState(
    null,
    '',
    `${base}${fake !== null ? `?fake=${encodeURIComponent(fake)}` : ''}`,
  )
  dispatchEvent(new Event(ROUTE_EVENT))
}
