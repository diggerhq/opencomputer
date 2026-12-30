import type { Channel, ClientFrame, Principal, ServerFrame, UploadRequest } from '@opencomputer/sdk/computer'
import type { Host, Location, Pane } from './host'
import { NOWHERE } from './host'
import { isInspect, openInspect } from './inspect/route'
import { onPhone } from './phone/use-phone'

// The browser's host (spec 25): the dashboard's cookie, one socket per tab,
// the URL as the location.

// /<base> (home), /<base>/new, /<base>/scheduled, /<base>/bots, /<base>/t/<thread>[/settings]?at=<seq>&call=<id>&q=<passage>, and old /<base>/k/<track> links; ?r=<result> over any of them.
const pathOf = (l: Location) =>
  l.thread ? `/t/${encodeURIComponent(l.thread)}${l.settings ? '/settings' : ''}` : l.track ? `/k/${encodeURIComponent(l.track)}` : l.start ? '/new' : l.scheduled ? '/scheduled' : l.bots ? '/bots' : ''

const PANES: Pane[] = ['threads', 'side', 'search']

/** The full address of a thread or track, without this tab's other parameters. */
// `origin`: another app's, for a shell whose own addresses open nowhere else (the Mac app's).
export function urlLink(base: string, origin?: string): NonNullable<Host['link']> {
  return (l) => {
    const q = params(new URLSearchParams(), l).toString()
    return `${origin ?? location.origin}${base}${pathOf(l)}${q ? `?${q}` : ''}`
  }
}

const params = (q: URLSearchParams, l: Location) => {
  for (const [k, v] of [
    ['r', l.result],
    ['at', l.at === null ? null : String(l.at)],
    ['call', l.call],
    ['pane', l.pane],
    // Only within a message: words alone name no place.
    ['q', l.at === null ? null : l.q],
  ] as const)
    if (v) q.set(k, v)
    else q.delete(k)
  return q
}

export function urlLocation(base: string): Host['location'] {
  const read = (): Location => {
    const rest = location.pathname.startsWith(base) ? location.pathname.slice(base.length) : ''
    const [, kind, id, part] = rest.split('/')
    const q = new URLSearchParams(location.search)
    const thread = kind === 't' && id ? decodeURIComponent(id) : null
    const at = thread ? Number.parseInt(q.get('at') ?? '', 10) : Number.NaN
    return {
      ...NOWHERE,
      thread,
      track: kind === 'k' && id ? decodeURIComponent(id) : null,
      at: Number.isFinite(at) ? at : null,
      call: thread ? q.get('call') : null,
      q: Number.isFinite(at) ? q.get('q') : null,
      start: kind === 'new',
      scheduled: kind === 'scheduled',
      settings: !!thread && part === 'settings',
      bots: kind === 'bots',
      result: q.get('r'),
      pane: PANES.find((p) => p === q.get('pane')) ?? null,
    }
  }
  const write = (l: Location) => {
    const path = pathOf(l)
    // Other parameters (the fake's switches) stay.
    const qs = params(new URLSearchParams(location.search), l).toString()
    // At the root of an origin home has no path of its own, and an empty one means the page's.
    return `${base + path || '/'}${qs ? `?${qs}` : ''}`
  }
  return {
    get: read,
    set(l, o) {
      const url = write(l)
      if (url === location.pathname + location.search) return
      if (o?.replace) history.replaceState(history.state, '', url)
      else history.pushState({ oc: ((history.state as { oc?: number } | null)?.oc ?? 0) + 1 }, '', url)
    },
    // Only within this app: a first page opened from a link has nothing of ours behind it.
    back() {
      if (!(history.state as { oc?: number } | null)?.oc) return false
      history.back()
      return true
    },
    onChange(cb) {
      // Inspect's addresses are not the surface's: it is not mounted there.
      const on = () => {
        if (!isInspect(base, location.pathname)) cb(read())
      }
      addEventListener('popstate', on)
      return () => removeEventListener('popstate', on)
    },
  }
}

export function socketChannel(url: string, protocols: string[]): Channel {
  const ws = new WebSocket(url, protocols)
  const queue: string[] = []
  let frame: (f: ServerFrame) => void = () => {}
  let state: (s: 'open' | 'closed') => void = () => {}
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    state('closed')
  }
  ws.onopen = () => {
    for (const f of queue.splice(0)) ws.send(f)
    state('open')
  }
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return
    try {
      frame(JSON.parse(e.data) as ServerFrame)
    } catch {
      // Not a frame.
    }
  }
  ws.onclose = close
  ws.onerror = close
  return {
    send(f: ClientFrame) {
      const text = JSON.stringify(f)
      if (ws.readyState === WebSocket.OPEN) ws.send(text)
      else if (ws.readyState === WebSocket.CONNECTING) queue.push(text)
    },
    onFrame(cb) {
      frame = cb
    },
    onState(cb) {
      state = cb
      if (ws.readyState === WebSocket.OPEN) cb('open')
      else if (closed) cb('closed')
    },
    close() {
      ws.close()
      close()
    },
  }
}

// What every browser host shares: notifications from the page, links in a new tab, what a phone's browser does.
export function browserParts(): Pick<Host, 'notify' | 'badge' | 'openExternal' | 'onOpen' | 'tick' | 'backSwipe'> {
  let open: Parameters<Host['onOpen']>[0] = () => {}
  // Permission can only be asked from a gesture: the first click asks. A phone is not asked: its
  // browsers show no notification made by a page.
  if (!onPhone() && typeof Notification !== 'undefined' && Notification.permission === 'default')
    addEventListener('pointerdown', () => void Notification.requestPermission(), { once: true })
  return {
    notify(n) {
      // Only while the person is elsewhere (R27).
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || document.hasFocus()) return
      const note = new Notification(n.title, { body: n.body, tag: n.threadId })
      note.onclick = () => {
        window.focus()
        open({ threadId: n.threadId, askId: n.askId })
        note.close()
      }
    },
    badge() {},
    openExternal(url) {
      window.open(url, '_blank', 'noopener')
    },
    onOpen(cb) {
      open = cb
    },
    tick: () => void navigator.vibrate?.(8),
    // Every browser on iOS, which none of them says any other way.
    backSwipe: typeof CSS !== 'undefined' && CSS.supports('-webkit-touch-callout', 'none'),
  }
}

// A PUT whose progress is reported (work 126, K3): `fetch` cannot say how much
// of a body has gone, XMLHttpRequest can. The reply is read back as a Response
// so the client treats it as any other. A signed URL is sent to with
// `credentials: false`: no cookie, and no header but the ones it was signed with.
export function xhrUpload(url: string, req: UploadRequest, o?: { credentials?: boolean; headers?: Record<string, string> }): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(req.method, url)
    xhr.withCredentials = o?.credentials ?? true
    for (const [k, v] of Object.entries({ ...req.headers, ...o?.headers })) xhr.setRequestHeader(k, v)
    xhr.upload.onprogress = (e) => req.onProgress(e.loaded, e.lengthComputable ? e.total : req.body.size)
    xhr.onload = () => {
      const headers = new Headers()
      for (const line of xhr.getAllResponseHeaders().trim().split(/\r?\n/)) {
        const i = line.indexOf(':')
        if (i > 0) headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim())
      }
      // A 204 may carry no body; `Response` refuses one with a null body status.
      const empty = xhr.status === 204 || xhr.status === 205 || xhr.status === 304
      resolve(new Response(empty ? null : xhr.responseText, { status: xhr.status, headers }))
    }
    xhr.onerror = () => reject(new TypeError('network error'))
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'))
    req.signal.addEventListener('abort', () => xhr.abort(), { once: true })
    xhr.send(req.body)
  })
}

// The page's entry script against the one the server serves now: a deploy names a new one.
const ENTRY = /<script[^>]*type="module"[^>]*src="([^"]+)"/
export function webBuild(): NonNullable<Host['build']> {
  return {
    async newer() {
      const mine = document.querySelector('script[type="module"][src]')?.getAttribute('src')
      if (!mine || import.meta.env.DEV) return false
      const reply = await fetch(location.pathname, { cache: 'no-store', credentials: 'same-origin' })
      if (!reply.ok) return false
      const theirs = ENTRY.exec(await reply.text())?.[1]
      return !!theirs && theirs !== mine
    },
    reload: () => location.reload(),
  }
}

export function webHost(o: {
  principal: Principal
  name?: string
  orgName?: string
  api: string
  base: string
  // The login expired while the page is open: off to log in again.
  signedOut: () => void
  billing?: string
  connections?: string
  people?: Host['people']
}): Host {
  const ws = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${o.api}/live`
  let out = false
  return {
    platform: 'web',
    principal: o.principal,
    name: o.name,
    orgName: o.orgName,
    billing: o.billing,
    connections: o.connections,
    people: o.people,
    api: {
      async fetch(path, init) {
        const reply = await fetch(`${o.api}${path}`, { ...init, credentials: 'include' })
        if (reply.status === 401 && !out) {
          out = true
          o.signedOut()
        }
        return reply
      },
      uploadTo: (url, req) => xhrUpload(url, req, { credentials: false }),
    },
    connect: () => socketChannel(ws, ['oc.live.v1']),
    location: urlLocation(o.base),
    link: urlLink(o.base),
    inspect: (thread, at) => openInspect(o.base, thread, at),
    build: webBuild(),
    ...browserParts(),
  }
}
