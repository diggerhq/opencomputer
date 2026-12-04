import type { Channel, ClientFrame, Principal, ServerFrame, UploadRequest } from '@opencomputer/sdk/computer'
import type { Host, Location } from './host'
import { NOWHERE } from './host'

// The browser's host (spec 25): the dashboard's cookie, one socket per tab,
// the URL as the location.

// /<base>, /<base>/new, /<base>/t/<thread>, /<base>/k/<track>; ?r=<result> over any of them.
const pathOf = (l: Location) =>
  l.thread ? `/t/${encodeURIComponent(l.thread)}` : l.track ? `/k/${encodeURIComponent(l.track)}` : l.start ? '/new' : ''

/** The full address of a thread or track, without this tab's other parameters. */
export function urlLink(base: string): NonNullable<Host['link']> {
  return (l) => `${location.origin}${base}${pathOf(l)}${l.result ? `?r=${encodeURIComponent(l.result)}` : ''}`
}

export function urlLocation(base: string): Host['location'] {
  const read = (): Location => {
    const rest = location.pathname.startsWith(base) ? location.pathname.slice(base.length) : ''
    const [, kind, id] = rest.split('/')
    const result = new URLSearchParams(location.search).get('r')
    return {
      ...NOWHERE,
      thread: kind === 't' && id ? decodeURIComponent(id) : null,
      track: kind === 'k' && id ? decodeURIComponent(id) : null,
      start: kind === 'new',
      result,
    }
  }
  const write = (l: Location) => {
    const path = pathOf(l)
    // Other parameters (the fake's switches) stay.
    const q = new URLSearchParams(location.search)
    if (l.result) q.set('r', l.result)
    else q.delete('r')
    const qs = q.toString()
    return `${base}${path}${qs ? `?${qs}` : ''}`
  }
  return {
    get: read,
    set(l, o) {
      const url = write(l)
      if (url === location.pathname + location.search) return
      if (o?.replace) history.replaceState(null, '', url)
      else history.pushState(null, '', url)
    },
    onChange(cb) {
      const on = () => cb(read())
      addEventListener('popstate', on)
      return () => removeEventListener('popstate', on)
    },
  }
}

// A half-open socket (a sleep, a network change, a dropped connection) may not close for minutes, and
// until it does nothing arrives and nothing says so. A socket quiet for PROBE_EVERY_MS, or one on a tab
// just shown, is sent a bare ping, answered at the edge without waking Live; one that answers nothing
// within PROBE_WAIT_MS is closed, so the client reconnects. The desktop app's socket does the same.
export const PROBE_EVERY_MS = 30_000
export const PROBE_WAIT_MS = 10_000
const PING = '{"t":"ping"}'
const PONG = '{"t":"pong"}'

export function socketChannel(url: string, protocols: string[]): Channel {
  const ws = new WebSocket(url, protocols)
  const queue: string[] = []
  let frame: (f: ServerFrame) => void = () => {}
  let state: (s: 'open' | 'closed') => void = () => {}
  let closed = false
  let heardAt = Date.now()
  // When the ping out was sent; null when none is waiting for an answer.
  let pingedAt: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const probe = (now: boolean) => {
    if (timer) clearTimeout(timer)
    timer = null
    if (closed || ws.readyState !== WebSocket.OPEN) return
    const at = Date.now()
    if (pingedAt !== null) {
      if (at - pingedAt >= PROBE_WAIT_MS) return void (ws.close(), close())
      timer = setTimeout(() => probe(false), PROBE_WAIT_MS - (at - pingedAt))
      return
    }
    const quiet = at - heardAt
    if (now || quiet >= PROBE_EVERY_MS) {
      pingedAt = at
      ws.send(PING)
      timer = setTimeout(() => probe(false), PROBE_WAIT_MS)
      return
    }
    timer = setTimeout(() => probe(false), PROBE_EVERY_MS - quiet)
  }
  const shown = () => {
    if (document.visibilityState === 'visible') probe(true)
  }
  const close = () => {
    if (closed) return
    closed = true
    if (timer) clearTimeout(timer)
    removeEventListener('online', shown)
    document.removeEventListener('visibilitychange', shown)
    state('closed')
  }
  addEventListener('online', shown)
  document.addEventListener('visibilitychange', shown)
  ws.onopen = () => {
    for (const f of queue.splice(0)) ws.send(f)
    heardAt = Date.now()
    state('open')
    probe(false)
  }
  ws.onmessage = (e) => {
    heardAt = Date.now()
    pingedAt = null
    // The answer to a liveness ping is this channel's, not the client's.
    if (typeof e.data !== 'string' || e.data === PONG) return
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

// What every browser host shares: notifications from the page, links in a new tab.
export function browserParts(): Pick<Host, 'notify' | 'badge' | 'openExternal' | 'onOpen'> {
  let open: Parameters<Host['onOpen']>[0] = () => {}
  // Permission can only be asked from a gesture: the first click asks.
  if (typeof Notification !== 'undefined' && Notification.permission === 'default')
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

export function webHost(o: {
  principal: Principal
  name?: string
  api: string
  base: string
  // The login expired while the page is open: off to log in again.
  signedOut: () => void
  billing?: string
}): Host {
  const ws = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${o.api}/live`
  let out = false
  return {
    platform: 'web',
    principal: o.principal,
    name: o.name,
    billing: o.billing,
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
    ...browserParts(),
  }
}
