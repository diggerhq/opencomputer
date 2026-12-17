import type { ApiEvent, Channel, PlaceRow, ReadRow, Row, ServerFrame } from '@opencomputer/sdk/computer'
import recording from './demo-data.json'
import { FOCUS_FILES } from './focus-fixture'
import { NOWHERE, type Host, type Location } from './host'

// The host a session in focus is read through in the demo of areas and work
// (`areas-demo.ts`): the sessions and results of the demo's rows as today's
// feed rows, each session's log from `focus-fixture.ts`, and a short scripted
// turn when something is sent, so sending and streaming can be watched. Its
// location is held in memory: the page's address is the view of areas'.
// Nothing here reaches a server, and a write other than a turn is never
// answered, as in `host-demo.ts`.

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// What the session says back, by a word in what was sent.
function answerTo(input: string): string {
  if (/\b(vercel|devrel)\b/i.test(input))
    return 'Thanks. I wrote to Lee Robinson directly with the four-line note and the booking link, and marked Vercel as “contacted, named person” in the tracker. I will say here when he answers.'
  if (/\bramp\b/i.test(input)) return 'Sent to Ramp: SSO in two weeks, a pilot workspace ready the day it ships, and a 30-minute check-in on the 9th.'
  if (/\b(soak|flag|5%|percent)\b/i.test(input)) return 'Understood. I will keep watching the soak test and post the numbers here at the four-hour mark.'
  if (/\?\s*$/.test(input.trim())) return 'Good question. From what I have so far: the tracker has the latest on every team, and nothing is waiting on you apart from the asks on the right.'
  return 'Got it. I folded that into the plan and will say here when it is done.'
}

export function focusHost(o: { principal: { org: string; subject: string }; name: string; rows: () => readonly Row[]; logs: () => Record<string, ApiEvent[]> }): Host {
  let logs: Record<string, ApiEvent[]> | null = null
  const logOf = (sid: string) => (logs ??= o.logs())[sid] ?? []
  const cursor = (sid: string) => `e1.0.${logOf(sid).length}`

  // Today's feed rows for the sessions and results of the demo's rows.
  const feedRows = (): unknown[] => {
    const out: unknown[] = []
    for (const r of o.rows()) {
      if (r.kind === 'result') out.push(r)
      if (r.kind !== 'session') continue
      out.push({ ...r, lastSeq: logOf(r.id).length })
      const place: PlaceRow = {
        kind: 'place',
        id: r.id,
        version: 1,
        sessionId: r.id,
        trackId: null,
        position: Date.parse(r.createdAt),
        placedBy: `user:${r.owner.id}`,
        parentSession: r.parentSession ?? null,
        doneAt: null,
        outcome: null,
        doneBy: null,
        keep: false,
        broughtBackAt: null,
        earlierAt: null,
        readySeq: null,
        readyWhat: null,
        readyResult: null,
        attention: null,
      }
      const read: ReadRow = { kind: 'read', id: r.id, version: 1, member: o.principal.subject, sessionId: r.id, readSeq: 1_000_000 }
      out.push(place, read)
    }
    return out
  }

  function reply(path: string): Response {
    const url = new URL(path, 'http://demo')
    const after = url.searchParams.get('after')
    if (url.pathname === '/feed') {
      const head = { protocol: 1, org: o.principal.org, subject: o.principal.subject, version: 1, counts: { earlier: 0, trackEarlier: {} } }
      return json(200, after === null ? { ...head, from: null, to: 'f1.1', more: false, rows: feedRows(), gone: [] } : { ...head, from: after, to: after, more: false, rows: [], gone: [] })
    }
    const events = /^\/sessions\/([^/]+)\/events$/.exec(url.pathname)
    if (events) {
      const sid = events[1]
      if (after !== null) {
        const from = Number(after.split('.').pop() ?? 0)
        return json(200, { events: logOf(sid).filter((e) => e.seq > from), cursor: cursor(sid), hasMore: false })
      }
      return json(200, { events: logOf(sid), cursor: cursor(sid), hasMore: false, earlierTurns: [] })
    }
    const file = /^\/work\/results\/([^/]+)\/file$/.exec(url.pathname)
    if (file && FOCUS_FILES[file[1]] !== undefined) return new Response(FOCUS_FILES[file[1]], { status: 200, headers: { 'content-type': 'text/markdown' } })
    if (url.pathname === '/capabilities') return json(200, recording.replies['/capabilities'])
    return json(404, { error: { code: 'not_found', message: 'Not in the demo.' } })
  }

  // The open socket's frame callback, for the scripted turn.
  let toSocket: (f: ServerFrame) => void = () => {}
  const playing = new Set<string>()

  const play = async (sid: string, turnId: string, input: string) => {
    const log = logOf(sid)
    let n = 0
    const send = (...events: Omit<ApiEvent, 'id' | 'seq' | 'createdAt' | 'sessionId'>[]) => {
      const from = cursor(sid)
      const out = events.map((e) => ({ ...e, id: `ev_focus_${turnId}_${++n}`, seq: log.length + 1, createdAt: new Date().toISOString(), sessionId: sid }))
      // Each takes the next seq as it is added.
      for (const e of out) {
        e.seq = log.length + 1
        log.push(e)
      }
      toSocket({ t: 'events', session: sid, from, to: cursor(sid), events: out })
    }
    const ev = (type: string, data: Record<string, unknown> = {}, turn: string | null = turnId) => ({ type, turnId: turn, actor: null, data })
    playing.add(sid)
    await sleep(250)
    send(
      { type: 'message.received', turnId, actor: { id: o.principal.subject, name: o.name, via: 'web', client: null }, data: { input, messageId: turnId } },
      ev('session.status_changed', { from: 'idle', to: 'running' }, null),
      ev('turn.started', { turn: { trigger: 'message' } }),
    )
    await sleep(900)
    send(ev('reasoning.completed', { text: '', redacted: true, durationMs: 900 }))
    const callId = `${turnId}_1`
    send(ev('tool.started', { callId, toolName: 'Read', title: 'Read `partners/tracker.csv`', parentCallId: null }))
    await sleep(1100)
    send(ev('tool.completed', { callId, toolName: 'Read', title: 'Read `partners/tracker.csv`', parentCallId: null }))
    const text = answerTo(input)
    const blockId = `${turnId}_b`
    let offset = 0
    for (const w of text.match(/\S+\s*/g) ?? []) {
      toSocket({ t: 'delta', session: sid, type: 'message.delta', turnId, data: { blockId, text: w }, offset })
      offset += w.length
      await sleep(28)
    }
    await sleep(60)
    send(ev('message.completed', { blockId, parentCallId: null, text }), ev('turn.completed'), ev('session.status_changed', { from: 'running', to: 'idle' }, null))
    playing.delete(sid)
  }

  function write(path: string, init?: RequestInit): Promise<Response> {
    const turn = /^\/sessions\/([^/]+)\/turns$/.exec(path)
    if (turn && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { id: string; input: string }
      if (!playing.has(turn[1])) void play(turn[1], body.id, body.input)
      return Promise.resolve(json(200, {}))
    }
    if (/\/interrupt$/.test(path)) return Promise.resolve(json(200, {}))
    return new Promise<Response>(() => {})
  }

  function channel(): Channel {
    let frame: (f: ServerFrame) => void = () => {}
    toSocket = (f) => frame(f)
    return {
      send(f) {
        if (f.t !== 'hello') return
        const ready: ServerFrame = { t: 'ready', connectionId: 'focus-demo', protocol: 1, org: o.principal.org, subject: o.principal.subject, expiresAt: '2100-01-01T00:00:00Z', limits: {} }
        queueMicrotask(() => frame(ready))
      },
      onFrame(cb) {
        frame = cb
      },
      onState(cb) {
        queueMicrotask(() => cb('open'))
      },
      close() {
        toSocket = () => {}
      },
    }
  }

  // Held here, not in the address: the page's address is the view of areas'.
  // Nothing outside the store moves it, so `onChange` never calls back.
  let here: Location = NOWHERE
  return {
    platform: 'web',
    principal: o.principal,
    name: o.name,
    api: { fetch: (path, init) => ((init?.method ?? 'GET') === 'GET' ? Promise.resolve(reply(path)) : write(path, init)) },
    connect: channel,
    notify() {},
    badge() {},
    openExternal(url) {
      window.open(url, '_blank', 'noopener')
    },
    onOpen() {},
    location: {
      get: () => here,
      set(l) {
        here = l
      },
      onChange: () => () => {},
    },
  }
}
