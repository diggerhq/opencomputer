// Where the person is in the view of areas and work (design 025 section
// 8.12.5): one value, parsed from and printed to a path under the surface's
// base. The same value is served by every host, so the parsing is here and not
// in a host.

export type Location = (
  | { screen: 'home' }
  | { screen: 'area'; area: string; work?: string }
  | { screen: 'settings'; area: string }
  | { screen: 'focus'; work: string }
  | { screen: 'focus'; area: string }
  | { screen: 'needs'; ask?: string }
  | { screen: 'sessions'; filter: SessionsFilter; session?: string }
) & { result?: string }

// The in-depth view's filters, as the address keeps them (`?area=&work=&is=&since=`).
export interface SessionsFilter {
  area?: string
  work?: string
  state?: string
  since?: string
}

export const HOME: Location = { screen: 'home' }

const seg = (s: string) => decodeURIComponent(s)

// `path` is the part under the base ('/a/ar_1/w/wk_2'), `search` the query
// with or without its '?'. An unknown path is `home`. `start` is the `/new`
// alias: the default area with the box in "new work here".
export function parsePath(path: string, search = ''): { loc: Location; start: boolean } {
  const p = path.split('/').filter(Boolean).map(seg)
  const q = new URLSearchParams(search)
  const result = q.get('r') ?? undefined
  const done = (loc: Location, start = false) => ({ loc: result ? { ...loc, result } : loc, start })
  const filter = () => {
    const f: SessionsFilter = {}
    const area = q.get('area')
    const work = q.get('work')
    const state = q.get('is')
    const since = q.get('since')
    if (area) f.area = area
    if (work) f.work = work
    if (state) f.state = state
    if (since) f.since = since
    return f
  }
  if (p[0] === 'a' && p[1]) {
    if (p.length === 2) return done({ screen: 'area', area: p[1] })
    if (p[2] === 'w' && p[3] && p.length === 4) return done({ screen: 'area', area: p[1], work: p[3] })
    if (p[2] === 'settings' && p.length === 3) return done({ screen: 'settings', area: p[1] })
    if (p[2] === 'talk' && p.length === 3) return done({ screen: 'focus', area: p[1] })
    return done({ screen: 'area', area: p[1] })
  }
  if (p[0] === 'w' && p[1]) return done({ screen: 'focus', work: p[1] })
  if (p[0] === 'needs') {
    const ask = q.get('ask')
    return done(ask ? { screen: 'needs', ask } : { screen: 'needs' })
  }
  if (p[0] === 'sessions') return done(p[1] ? { screen: 'sessions', filter: filter(), session: p[1] } : { screen: 'sessions', filter: filter() })
  // A permanent alias: a link to a thread of the old view opens its session.
  if (p[0] === 't' && p[1]) return done({ screen: 'sessions', filter: {}, session: p[1] })
  if (p[0] === 'new') return done(HOME, true)
  return done(HOME)
}

export const parseLocation = (path: string, search = ''): Location => parsePath(path, search).loc

// The path under the base, with its query. `parseLocation(printLocation(l))` is `l`.
export function printLocation(loc: Location): string {
  const e = encodeURIComponent
  const q = new URLSearchParams()
  let path = '/'
  switch (loc.screen) {
    case 'home':
      break
    case 'area':
      path = `/a/${e(loc.area)}${loc.work ? `/w/${e(loc.work)}` : ''}`
      break
    case 'settings':
      path = `/a/${e(loc.area)}/settings`
      break
    case 'focus':
      path = 'work' in loc ? `/w/${e(loc.work)}` : `/a/${e(loc.area)}/talk`
      break
    case 'needs':
      path = '/needs'
      if (loc.ask) q.set('ask', loc.ask)
      break
    case 'sessions':
      path = loc.session ? `/sessions/${e(loc.session)}` : '/sessions'
      if (loc.filter.area) q.set('area', loc.filter.area)
      if (loc.filter.work) q.set('work', loc.filter.work)
      if (loc.filter.state) q.set('is', loc.filter.state)
      if (loc.filter.since) q.set('since', loc.filter.since)
      break
  }
  if (loc.result) q.set('r', loc.result)
  const s = q.toString()
  return s ? `${path}?${s}` : path
}

export const sameLocation = (a: Location, b: Location): boolean => printLocation(a) === printLocation(b)

// The area a location names, when it names one.
export function areaOfLocation(loc: Location): string | null {
  if (loc.screen === 'area' || loc.screen === 'settings') return loc.area
  if (loc.screen === 'focus' && 'area' in loc) return loc.area
  return null
}

// What a host serves a location through (the `Host` seam's part for this
// view): the web host over the address bar, the demo host the same, a test
// over memory.
export interface LocationPort {
  get(): { loc: Location; start: boolean }
  // `replace` rewrites the current history entry; otherwise a new one is pushed.
  set(loc: Location, opt: { replace: boolean }): void
  // Called when the person moves through history.
  onChange(fn: (loc: Location) => void): () => void
}

export function memoryLocation(first: Location = HOME): LocationPort & { stack: Location[]; back(): void } {
  const stack: Location[] = [first]
  const subs = new Set<(loc: Location) => void>()
  return {
    stack,
    get: () => ({ loc: stack[stack.length - 1], start: false }),
    set(loc, { replace }) {
      if (replace) stack[stack.length - 1] = loc
      else stack.push(loc)
    },
    onChange(fn) {
      subs.add(fn)
      return () => subs.delete(fn)
    },
    back() {
      if (stack.length > 1) stack.pop()
      for (const fn of subs) fn(stack[stack.length - 1])
    },
  }
}

// The address bar as a `LocationPort`, under `base` ('/computer/areas').
export function urlLocationPort(base: string): LocationPort {
  const read = () => {
    const path = location.pathname.startsWith(base) ? location.pathname.slice(base.length) : '/'
    return parsePath(path || '/', location.search)
  }
  // What the demo and the tests of a preview pass in the query stays in it.
  const keep = () => {
    const q = new URLSearchParams(location.search)
    const out = new URLSearchParams()
    for (const k of ['fake', 'state']) if (q.has(k)) out.set(k, q.get(k) ?? '')
    return out
  }
  const href = (loc: Location) => {
    const [path, query = ''] = printLocation(loc).split('?')
    const q = keep()
    for (const [k, v] of new URLSearchParams(query)) q.set(k, v)
    const s = q.toString()
    return `${base}${path === '/' ? '' : path}${s ? `?${s}` : ''}`
  }
  return {
    get: read,
    set(loc, { replace }) {
      const to = href(loc)
      if (to === location.pathname + location.search) return
      if (replace) history.replaceState(history.state, '', to)
      else history.pushState(null, '', to)
    },
    onChange(fn) {
      const on = () => fn(read().loc)
      window.addEventListener('popstate', on)
      return () => window.removeEventListener('popstate', on)
    },
  }
}
