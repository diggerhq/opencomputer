import type {
  Channel,
  ClientFrame,
  Principal,
  ServerFrame,
} from '@opencomputer/sdk/computer'
import type { AppUpdate, Host, Location, OrgChoice } from './host'
import { NOWHERE } from './host'
import { urlLink, xhrUpload } from './host-web'

// The Mac app's host, over the preload bridge of spec 42.3. The page sees a
// channel and never a socket or a token; API requests go to `/api/…` on the
// app's own origin, where the main process adds the credential.

type Target = {
  threadId?: string
  trackId?: string
  askId?: string
  new?: boolean
}
type FromMain =
  | { t: 'chan.frame'; frame: ServerFrame }
  | { t: 'chan.state'; state: 'open' | 'closed' }
  | { t: 'backup.data'; id: string; data: Uint8Array | null }
  | { t: 'open'; target: Target }
  | { t: 'answer'; threadId: string; askId: string; choice: string }
  | { t: 'principal'; principal: Principal }
  | { t: 'signed-out' }
  | { t: 'update'; update: AppUpdate | null }
  | { t: 'orgs'; id: string; orgs: OrgChoice[] | null }
  | { t: 'org.error'; message: string }

export interface Bridge {
  send(msg: Record<string, unknown>): void
  on(cb: (msg: FromMain) => void): void
  host: {
    platform: 'desktop'
    api?: number
    principal: Principal
    name?: string
    hotkey?: string
    web?: string
  }
}

declare global {
  interface Window {
    oc?: Bridge
  }
}

export function desktopHost(oc: Bridge): Host {
  let frame: (f: ServerFrame) => void = () => {}
  let state: (s: 'open' | 'closed') => void = () => {}
  let open: (t: Target) => void = () => {}
  let answer: (a: {
    threadId: string
    askId: string
    choice: string
  }) => void = () => {}
  let linked: 'open' | 'closed' = 'closed'
  const reads = new Map<string, (d: Uint8Array | null) => void>()
  const moved = new Set<(l: Location) => void>()
  let loc: Location = NOWHERE
  let update: AppUpdate | null = null
  const updates = new Set<(u: AppUpdate | null) => void>()
  const orgReads = new Map<string, (o: OrgChoice[] | null) => void>()
  let switching: { reject(e: Error): void } | null = null

  oc.on((m) => {
    if (m.t === 'chan.frame') frame(m.frame)
    else if (m.t === 'chan.state') {
      linked = m.state
      state(m.state)
    } else if (m.t === 'backup.data') {
      reads.get(m.id)?.(m.data)
      reads.delete(m.id)
    } else if (m.t === 'open') open(m.target)
    else if (m.t === 'answer') answer(m)
    else if (m.t === 'orgs') {
      orgReads.get(m.id)?.(m.orgs)
      orgReads.delete(m.id)
    } else if (m.t === 'org.error') {
      switching?.reject(new Error(m.message))
      switching = null
    } else if (m.t === 'update') {
      update = m.update
      for (const cb of updates) cb(update)
    }
    // Another person's rows must never show: start again as whoever it is now.
    // Signed out, the shell takes the window to its sign-in page; a reload
    // here would race that and come back as a blank app with no principal.
    else if (m.t === 'principal') location.reload()
  })

  return {
    platform: 'desktop',
    principal: oc.host.principal,
    name: oc.host.name,
    hotkey: oc.host.hotkey,
    // Older shells don't say where the web app is; those get no billing or connections link.
    billing: oc.host.web ? `${oc.host.web}/billing` : undefined,
    connections: oc.host.web
      ? `${oc.host.web}/managed-agents/connections`
      : undefined,
    // A thread's link is the web app's address of it, as the phone's is: the app's own `oc://` one opens nowhere else.
    link: oc.host.web ? urlLink('/computer/work', oc.host.web) : undefined,
    // The shell answers `/api` only to its own page, which says so (spec 24.2).
    api: {
      fetch(path, init) {
        const headers = new Headers(init?.headers)
        headers.set('x-oc-app', '1')
        return fetch(`/api${path}`, { ...init, headers })
      },
      // Straight to the signed URL: the shell's `/api` relays JSON only.
      uploadTo: (url, req) => xhrUpload(url, req, { credentials: false }),
    },
    // One relay for the app: each "connection" is a view of it.
    connect(): Channel {
      return {
        send: (f: ClientFrame) => oc.send({ t: 'chan.send', frame: f }),
        onFrame(cb) {
          frame = cb
        },
        onState(cb) {
          state = cb
          if (linked === 'open') cb('open')
        },
        close() {},
      }
    },
    notify: (n) => oc.send({ t: 'notify', n }),
    badge: (count) => oc.send({ t: 'badge', count }),
    ready: () => oc.send({ t: 'ready' }),
    busy: (busy) => oc.send({ t: 'busy', busy }),
    openExternal: (url) => oc.send({ t: 'open.external', url }),
    appUpdate: {
      on(cb) {
        updates.add(cb)
        cb(update)
        return () => updates.delete(cb)
      },
      install: () => oc.send({ t: 'update.install' }),
    },
    signOut: () => oc.send({ t: 'signout' }),
    // Shell API 3. The web app's pages take `?org=` to open on the app's org.
    account:
      (oc.host.api ?? 0) >= 3 && oc.host.web
        ? {
            orgs: () =>
              new Promise((resolve) => {
                const id = crypto.randomUUID()
                orgReads.set(id, resolve)
                oc.send({ t: 'orgs.read', id })
              }),
            // Done when the shell's `principal` reloads the page.
            switchOrg: (org) =>
              new Promise((_, reject) => {
                switching?.reject(new Error('Switched again'))
                switching = { reject }
                oc.send({ t: 'org.switch', org })
              }),
            web: (path) =>
              `${oc.host.web}${path}?org=${encodeURIComponent(oc.host.principal.org)}`,
          }
        : undefined,
    onOpen(cb) {
      open = cb
    },
    onAnswer(cb) {
      answer = cb
    },
    backup: {
      read: (what) =>
        new Promise((resolve) => {
          const id = crypto.randomUUID()
          reads.set(id, resolve)
          oc.send({ t: 'backup.read', what, id })
        }),
      write: (what, data) => {
        oc.send({ t: 'backup.write', what, data })
        return Promise.resolve()
      },
    },
    location: {
      get: () => loc,
      set(l) {
        loc = l
        const path = l.thread
          ? `/t/${l.thread}`
          : l.track
            ? `/k/${l.track}`
            : l.start
              ? '/new'
              : '/'
        const q = new URLSearchParams()
        if (l.result) q.set('r', l.result)
        if (l.thread && l.at !== null) q.set('at', String(l.at))
        if (l.thread && l.call) q.set('call', l.call)
        const qs = q.toString()
        oc.send({ t: 'location', path: qs ? `${path}?${qs}` : path })
      },
      onChange(cb) {
        moved.add(cb)
        return () => moved.delete(cb)
      },
    },
  }
}
