// What happened while the page loaded, as timestamps (work 178, 184). Nothing
// is measured here: Tinybird works out the times (`page_loads.pipe`). The page
// notes what only it can see, a thing painted or a placeholder up, and the
// browser already keeps when each request was sent and answered. It all goes
// in one `POST /telemetry` once the load is over, so that it slows nothing.

import { openedFromDevice } from '@/from-device/page'

/** What a placeholder stands in for. The service drops any other (telemetry/app-load.ts). */
export type Wait = 'me' | 'home' | 'chunk' | 'host' | 'surface' | 'list'
export type Painted = 'shell' | 'list' | 'thread'

export interface Mark {
  mark: string
  on?: string
  // The page's clock, epoch ms.
  at: number
  // Of an answer: from the browser's cache.
  cached?: 0 | 1
}
export interface PageLoad {
  load_id: string
  session_id?: string
  marks: Mark[]
}

const OVER_MS = 30_000
const MAX_MARKS = 100
const API = '/api/managed-agents/computer'

const epoch = (sincePage: number) =>
  Math.round(performance.timeOrigin + sincePage)

let load: PageLoad | null = null
let over = false
let send: ((l: PageLoad) => void) | null = null

/** What just happened, for as long as the page is loading. */
export function mark(m: Omit<Mark, 'at'>) {
  if (load && !over && load.marks.length < MAX_MARKS)
    load.marks.push({ ...m, at: epoch(performance.now()) })
}

/** The requests a load waits for, by a closed word; never an address. */
export function requestOf(
  address: string,
  entry: string | undefined,
  session: string | undefined,
): string | null {
  if (address === entry) return 'script'
  const { pathname, searchParams } = new URL(address)
  if (pathname === '/api/dashboard/me') return 'me'
  if (pathname === `${API}/feed`)
    return searchParams.get('kinds') === 'pref' ? 'principal' : 'feed'
  if (session && pathname === `${API}/sessions/${session}/events`)
    return 'events'
  return null
}

// The first of each, from the browser's own record. One not answered yet is not in it.
function requests(session: string | undefined): Mark[] {
  const entry = document.querySelector<HTMLScriptElement>(
    'script[type="module"][src]',
  )?.src
  const seen = new Set<string>()
  const marks: Mark[] = []
  for (const r of performance.getEntriesByType(
    'resource',
  ) as PerformanceResourceTiming[]) {
    const on = requestOf(r.name, entry, session)
    if (!on || seen.has(on)) continue
    seen.add(on)
    marks.push(
      { mark: 'sent', on, at: epoch(r.startTime) },
      {
        mark: 'answered',
        on,
        at: epoch(r.responseEnd),
        cached: r.transferSize === 0 && r.decodedBodySize > 0 ? 1 : 0,
      },
    )
  }
  return marks
}

function end() {
  if (!load || over) return
  over = true
  load.marks.push(...requests(load.session_id))
  flush()
}

function flush() {
  if (!load || !over || !send) return
  send(load)
  load = null
}

/** Called by the entry script, before the first render. A page opened in the background is nobody's wait. */
export function notePageLoad() {
  if (document.visibilityState !== 'visible') return
  const nav = performance.getEntriesByType(
    'navigation',
  )[0] as PerformanceNavigationTiming
  const session = /\/t\/(cs_[0-9a-z]+)/.exec(location.pathname)?.[1]
  load = {
    load_id: crypto.randomUUID(),
    ...(session ? { session_id: session } : {}),
    marks: [
      {
        mark: 'navigated',
        on: nav?.type === 'reload' ? 'reload' : 'open',
        at: epoch(0),
      },
    ],
  }
  mark({ mark: 'opened', on: openedFromDevice() ? 'device' : 'network' })
  mark({ mark: 'started' })
  setTimeout(end, OVER_MS)
  // The person left: what there is, is sent, and says so.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return
    mark({ mark: 'hidden' })
    end()
  })
}

/** Whether `session` is the thread the page was opened at: any other is a switch, not the load. */
export const openedAt = (session: string) => session === load?.session_id

/** How the page's load is sent, once the page can reach the API. */
export function sendPageLoad(
  post: (path: string, init: RequestInit) => Promise<unknown>,
) {
  send = (l) =>
    void post('/telemetry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'app.load', data: l }),
      // It may be sent as the page goes away.
      keepalive: true,
    }).catch(() => {})
  flush()
}
