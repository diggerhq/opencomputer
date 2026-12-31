import type { ApiEvent, AttachmentRef, Channel, Row, ServerFrame, SessionRow, UploadRequest } from '@opencomputer/sdk/computer'
import type { Host } from './host'
import { browserParts, urlLink, urlLocation } from './host-web'
import { openInspect } from './inspect/route'
import recording from './demo-data.json'
import { demoLog, readLog, type DemoShape } from './demo-log'
import { demoActor } from './demo-actor'
import { demoBot, type DemoBot } from './demo-bot'
import { demoMembers, demoPeople, demoTeamCards } from './demo-publish'
import { demoSchedules, type DemoSchedules } from './demo-schedules'
import { playTurn, type DemoTurn } from './demo-turn'
import { rank, wordsOf } from './ui/find-text'
import { inspectReply, withToolIO } from './demo-inspect'

// The surface over recorded data, to look at without a backend: `?fake` in
// development and previews. demo-data.json is what the real server answered
// for a small organization (scripts/demo-recording.ts). Nothing here is a
// rule of the server: a read gets its recorded reply or nothing new, and a
// write is never answered, so what it shows stays as the surface drew it.
// A message sent to a thread is the one exception: the thread plays a scripted
// turn (demo-turn.ts) over the socket, so sending and streaming can be watched.
// `?fake=empty` is the same organization with nothing in it. `?fake=long` and
// `?fake=tools` make one thread (LONG) a long one (demo-log.ts), read in pages
// the way the server answers them, each after a network's delay. `?fake=schedules` adds threads with
// schedules, whose times are taken from now (demo-schedules.ts). `?fake=bot` adds bots whose pages read two
// logs (demo-bot.ts); `&edit` proposes a change to one's instructions.
//
// Attachments (work 126) are the one thing the fake plays: a message of the
// recording carries files so their chips can be seen, their bytes are drawn
// here, and an upload is answered the way the server and its store would, so
// the composer's chips can be looked at in every state. A file named "slow"
// uploads part way and stops; one named "large" is refused as too large.
// A file the agent sends (a message asking for a chart, demo-turn.ts) has no
// row at first, then one uploading, then attached after SHARED_MS.
// People's Slack files (design 022 5.3): the billing thread's first message
// came from Slack with a photo, and the agent took that turn, so its row is
// attached; a later message there with a file was a turn the agent let pass,
// so the file has no row and stays a link to Slack.

const replies = recording.replies as Record<string, unknown>
const json = (status: number, body: unknown) =>
  // A 204 may carry no body, not even null.
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

// The message of the recording that is shown with files.
const WITH_FILES = 'ev_cs_0pmnvt9w0pba00an_read_1'
const FILES: AttachmentRef[] = [
  { id: 'at_demo_profile', name: 'build-profile.png', mimetype: 'image/png', bytes: 184_320 },
  { id: 'at_demo_flame', name: 'flamegraph.png', mimetype: 'image/png', bytes: 96_512 },
  { id: 'at_demo_log', name: 'ci-run-4821.log', mimetype: 'text/plain', bytes: 2_359_296 },
]

// Files the agent sent in a demo turn, by id: when.
const shared = new Map<string, { file: AttachmentRef; at: number }>()
const SHARED_MS = 8_000
const sharedRow = (id: string) => {
  const s = shared.get(id)
  if (!s) return null
  const age = Date.now() - s.at
  if (age < 1_000) return json(404, { error: { code: 'attachment_not_found', message: 'No row yet.' } })
  return json(200, { attachment: { ...s.file, state: age < SHARED_MS ? 'uploading' : 'attached', note: null } })
}

// A picture drawn here, in the file's own colours, as the bytes of a demo attachment.
function picture(name: string): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 400
  const g = canvas.getContext('2d')!
  const hue = [...name].reduce((n, c) => n + c.charCodeAt(0), 0) % 360
  const fill = g.createLinearGradient(0, 0, 640, 400)
  fill.addColorStop(0, `hsl(${hue} 60% 55%)`)
  fill.addColorStop(1, `hsl(${(hue + 60) % 360} 60% 35%)`)
  g.fillStyle = fill
  g.fillRect(0, 0, 640, 400)
  g.fillStyle = 'rgba(255,255,255,0.85)'
  for (let i = 0; i < 12; i++) g.fillRect(40 + i * 48, 360 - (((i * 97) % 11) + 1) * 26, 32, (((i * 97) % 11) + 1) * 26)
  g.font = '600 28px system-ui, sans-serif'
  g.fillText(name, 40, 56)
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b ?? new Blob()), 'image/png'))
}

// The "signed URL" of a recorded file: an object URL of bytes drawn here, made once.
const urls = new Map<string, Promise<string>>()
function signedUrl(path: string): Promise<Response> | null {
  const m = /^\/sessions\/[^/]+\/attachments\/([^/]+)\/url$/.exec(new URL(path, 'http://demo').pathname)
  if (!m) return null
  const file = FILES.find((f) => f.id === m[1]) ?? shared.get(m[1])?.file
  if (!file) return Promise.resolve(json(404, { error: { code: 'attachment_not_found', message: 'Not recorded.' } }))
  const bytes = () => (file.mimetype.startsWith('image/') ? picture(file.name) : Promise.resolve(new Blob([`[demo] ${file.name}\n`], { type: file.mimetype })))
  let url = urls.get(file.id)
  if (!url) urls.set(file.id, (url = bytes().then((b) => URL.createObjectURL(b))))
  return url.then((u) => json(200, { url: u, expiresAt: new Date(Date.now() + 300_000).toISOString() }))
}

// The three steps of an upload (work 126). The row: refused for a file named
// "large", else it answers where the bytes go.
const UPLOAD = 'https://demo.invalid/upload/'
function attachment(path: string, init?: RequestInit): Response | null {
  const m = /^\/sessions\/[^/]+\/attachments\/([^/]+)(\/complete)?$/.exec(path)
  if (!m) return null
  if (init?.method === 'DELETE') return new Response(null, { status: 204 })
  if (m[2]) return json(200, { attachment: { id: m[1], state: 'ready' } })
  const { name, mimetype } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { name?: string; mimetype?: string }
  if (name?.includes('large')) return json(413, { error: { code: 'attachment_too_large', message: 'A file can be at most 1 GB.' } })
  const upload = { url: `${UPLOAD}${m[1]}?name=${encodeURIComponent(name ?? '')}`, method: 'PUT', headers: { 'content-type': mimetype ?? 'application/octet-stream' }, expiresAt: new Date(Date.now() + 900_000).toISOString() }
  return json(201, { attachment: { id: m[1], state: 'uploading' }, upload })
}

// The store's reply to the bytes, after their progress: nearly all of it for
// a file named "slow", which then never ends.
async function upload(url: string, req: UploadRequest): Promise<Response> {
  const slow = (new URL(url).searchParams.get('name') ?? '').includes('slow')
  const steps = slow ? 6 : 10
  for (let i = 1; i <= steps; i++) {
    await new Promise((r) => setTimeout(r, 120))
    if (req.signal.aborted) throw new DOMException('aborted', 'AbortError')
    req.onProgress((req.body.size * i) / 10, req.body.size)
  }
  if (slow) return new Promise<Response>(() => {})
  return new Response(null, { status: 200 })
}

// The billing thread, its Slack message whose turn the agent took, and the Slack surface.
const BILLING = 'cs_zt3hr4eb8m5m5zp7'
const TAKEN = 'ev_cs_zt3hr4eb8m5m5zp7_1_1'
const SLACK_SURFACE = 'sf_demo0slack00001'
const slackFile = (id: string, name: string): AttachmentRef => ({
  id,
  name,
  mimetype: 'image/png',
  bytes: 212_480,
  external: { surfaceId: SLACK_SURFACE, url: `https://acme.slack.com/files/U07IGOR/F${id.slice(-6).toUpperCase()}/${name}` },
})
const TAKEN_FILE = slackFile('at_demo_wboard', 'whiteboard.png')
const SILENT_FILE = slackFile('at_demo_oldinv', 'old-invoice.png')
// Copied long ago: the store's row is attached.
shared.set(TAKEN_FILE.id, { file: TAKEN_FILE, at: 0 })

type Recorded = { id: string; seq: number; createdAt: string; type: string; data: Record<string, unknown> } & Record<string, unknown>
// The silent turn after the billing thread's recorded one: a Slack message with a file, and no reply.
function silentTurn(last: Recorded): Recorded[] {
  const at = '2026-11-26T18:20:00.000Z'
  const turnId = 'tn_demo0silent0'
  const base = { sessionId: BILLING, createdAt: at, actor: null }
  const slack = { id: 'usr_igor', name: null, via: 'slack', client: null }
  return [
    { ...base, id: 'ev_demo_silent_1', seq: last.seq + 1, turnId, type: 'message.received', actor: slack, data: { input: 'the old invoice mock, for whoever picks this up', ifBusy: 'queue', delivery: 'started', attachments: [SILENT_FILE], surfaceId: SLACK_SURFACE } },
    { ...base, id: 'ev_demo_silent_2', seq: last.seq + 2, turnId: null, type: 'session.status_changed', data: { from: 'idle', to: 'running' } },
    { ...base, id: 'ev_demo_silent_3', seq: last.seq + 3, turnId, type: 'turn.started', data: { turn: { trigger: 'message' } } },
    { ...base, id: 'ev_demo_silent_4', seq: last.seq + 4, turnId, type: 'turn.completed', data: { silent: true } },
    { ...base, id: 'ev_demo_silent_5', seq: last.seq + 5, turnId: null, type: 'session.status_changed', data: { from: 'running', to: 'idle' } },
  ]
}

function withFiles(recorded: unknown): unknown {
  const r = recorded as { events?: Recorded[]; lastSeq?: number; cursor?: string }
  if (!r?.events) return recorded
  const events = r.events.map((e) =>
    e.id === WITH_FILES
      ? { ...e, data: { ...e.data, attachments: FILES } }
      : e.id === TAKEN
        ? { ...e, actor: { ...(e.actor as object), via: 'slack' }, data: { ...e.data, attachments: [TAKEN_FILE], surfaceId: SLACK_SURFACE } }
        : e,
  )
  if (!events.some((e) => e.id === TAKEN)) return { ...r, events }
  const more = silentTurn(events[events.length - 1])
  const lastSeq = more[more.length - 1].seq
  return { ...r, events: [...events, ...more], lastSeq, cursor: `e1.1.${lastSeq}` }
}

// What `?fake=schedules` adds to the recording.
let schedules: DemoSchedules | null = null
// What `?fake=bot` adds.
let bots: DemoBot | null = null

function reply(path: string, empty: boolean): Response | Promise<Response> {
  const url = new URL(path, 'http://demo')
  const after = url.searchParams.get('after')
  const feed = replies['/feed'] as {
    rows: unknown[]
    to: string
    version: number
  }
  // `&plan=limited` or `&plan=invalid`: the notice over the text box.
  const plan = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('plan')
  if (url.pathname === '/me' && plan)
    return json(200, { subscription: { provider: 'claude', health: plan, limitedUntil: plan === 'limited' ? new Date(Date.now() + 26 * 3_600_000).toISOString() : null, fallback: 'credits' } })
  if (url.pathname === '/work/search') return empty ? json(200, { rows: [] }) : json(200, demoSearch(url.searchParams.get('q') ?? ''))
  if (url.pathname === '/feed') {
    if (empty) return json(200, { ...feed, rows: [], counts: { earlier: 0 } })
    return json(
      200,
      after === null
        ? { ...feed, rows: [...feed.rows, ...(schedules?.rows ?? []), ...(bots?.rows ?? [])] }
        : { ...feed, from: after, to: after, rows: [], gone: [] },
    )
  }
  if (url.pathname === '/bots/cards') {
    const list = new URLSearchParams(location.search).get('list')
    if (list === 'failed') return json(503, { error: { code: 'unavailable', message: 'The bots could not be read just now.' } })
    if (!bots) return json(200, { cards: list ? demoTeamCards(list) : [], nextCursor: null })
  }
  const known = bots?.api('GET', url, {}, actor.next)
  if (known) return known.silent ? new Promise(() => {}) : json(known.status, known.body)
  const added = (after === null ? schedules?.read(url.pathname) : undefined) ?? bots?.read(url)
  if (added) return json(200, added)
  // Inspect's reads (demo-inspect.ts).
  if (empty && url.pathname === '/sessions') return json(200, { sessions: [], nextCursor: null })
  const inspected = empty ? undefined : inspectReply(url, replies)
  if (inspected) return json(inspected.status, withFiles(inspected.body))
  if (after !== null)
    return json(200, { events: [], cursor: after, hasMore: false })
  const recorded =
    empty && url.pathname !== '/capabilities'
      ? undefined
      : replies[url.pathname]
  return recorded === undefined
    ? json(404, { error: { code: 'not_found', message: 'Not recorded.' } })
    : json(200, withToolIO(withFiles(recorded)))
}

// Search over the recording (work 193): thread names and results' titles, best match first.
function demoSearch(q: string) {
  const all = new Map<string, { row: Row; by: number }>()
  for (const from of ['/work/threads', '/feed'])
    for (const r of (replies[from] as { rows?: Row[] })?.rows ?? []) {
      if (r.kind !== 'session' && r.kind !== 'result') continue
      const by = rank(wordsOf(q), r.title ?? '', r.kind === 'result' ? r.ref.replace(/.*\/([^/]+)\/pull\/(\d+)$/, '$1 #$2') : '')
      if (by !== null) all.set(r.id, { row: r, by })
    }
  return { rows: [...all.values()].sort((a, b) => a.by - b.by).map((x) => x.row) }
}

// "Why is the build slow?", by id: the recording's order may change.
const LONG = 'cs_0pmnvt9w0pba00an'
// The long thread, when there is one: its session and its whole log.
let long: { sid: string; events: ApiEvent[] } | null = null
// What a read of the long thread waits, in ms: a round trip.
const LAG = 60

// The store's row of a file a demo turn sent.
function sharedRead(path: string): Promise<Response> | null {
  const m = /^\/sessions\/[^/]+\/attachments\/([^/]+)$/.exec(new URL(path, 'http://demo').pathname)
  const r = m && sharedRow(m[1])
  return r ? Promise.resolve(r) : null
}

function read(path: string, empty: boolean): Promise<Response> {
  const url = new URL(path, 'http://demo')
  if (url.pathname.endsWith('/uses') && new URLSearchParams(location.search).get('uses') === 'slow') return new Promise(() => {})
  if (url.pathname.endsWith('/doc') && new URLSearchParams(location.search).get('doc') === 'slow') return new Promise(() => {})
  // Never answered: the page of bots as it is until its cards come.
  if (url.pathname === '/bots/cards' && new URLSearchParams(location.search).get('list') === 'loading') return new Promise(() => {})
  const log = long
  if (!log || url.pathname !== `/sessions/${log.sid}/events`)
    return Promise.resolve(reply(path, empty))
  // A mark per read, for a trace of what opening a thread asked for.
  performance.mark(`demo:read${url.search}`)
  return new Promise((done) =>
    setTimeout(() => done(json(200, readLog(log.events, url.searchParams))), LAG),
  )
}

// The frame callback of the open socket, for the scripted turn.
let toSocket: (f: ServerFrame) => void = () => {}
// Each session's last seq and cursor, as the recording left them and the
// scripted turns moved them.
const logs = new Map<string, { seq: number; cursor: string | null }>()
const logOf = (sid: string) => {
  let log = logs.get(sid)
  if (!log && long?.sid === sid) {
    const seq = long.events.length
    logs.set(sid, (log = { seq, cursor: `e1.0.${seq}` }))
  }
  if (!log) {
    const recorded = withFiles(replies[`/sessions/${sid}/events`]) as
      | { cursor: string; events: { seq: number }[] }
      | undefined
    const seq = Math.max(0, ...(recorded?.events.map((e) => e.seq) ?? []))
    logs.set(sid, (log = { seq, cursor: recorded?.cursor ?? null }))
  }
  return log
}

const share = (turnId: string): AttachmentRef => {
  const file = { id: `at_demo_${turnId.replace(/\W/g, '')}`, name: 'install-time.png', mimetype: 'image/png', bytes: 48_213, external: null }
  shared.set(file.id, { file, at: Date.now() + 2_000 })
  return file
}

// Each session's demo turn while it runs: a message sent to it steers it.
const playing = new Map<string, DemoTurn>()

const play = (sid: string, turnId: string, input: string, held = false) => {
  const t = playTurn({
    sid,
    turnId,
    input,
    me: recording.principal.subject,
    log: logOf(sid),
    emit: (f) => toSocket(f),
    slow: /wait|slow/i.test(input),
    compact: /compact/i.test(input),
    file: /chart/i.test(input) ? share(turnId) : undefined,
    held,
    // Steers a turn did not take start the next one, as the runner's harness does.
    ended: (left) => {
      playing.delete(sid)
      if (left.length)
        play(sid, left[0].id, left.map((l) => l.input).join('\n\n'), true)
    },
  })
  playing.set(sid, t)
}

const actor = demoActor({ feed: replies['/feed'] as { to: string; rows: unknown[] }, emit: (f) => toSocket(f), play, schedules: () => schedules })

function write(path: string, init?: RequestInit): Promise<Response> {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
  const answered = bots?.api(init?.method ?? 'POST', new URL(path, 'http://demo'), body, actor.next)
  if (answered?.silent) return answered.silent === 'never' ? new Promise(() => {}) : Promise.reject(new TypeError('Failed to fetch'))
  if (answered) {
    if (answered.rows || answered.gone) queueMicrotask(() => actor.push(answered.rows ?? [], answered.gone))
    return Promise.resolve(json(answered.status, answered.body))
  }
  // No server voice key in the demo: a call or dictation asks for the person's own (design 035).
  if (path === '/work/voice/token') return Promise.resolve(json(409, { error: { code: 'feature_unavailable', message: 'Voice is not enabled on this server.' } }))
  const heard = actor.write(init?.method ?? 'POST', path, body)
  if (heard) return Promise.resolve(json(200, heard))
  const turn = /^\/sessions\/([^/]+)\/turns$/.exec(path)
  const interrupt = /^\/sessions\/([^/]+)\/interrupt$/.exec(path)
  const cancel = /^\/sessions\/([^/]+)\/turns\/([^/]+)\/cancel$/.exec(path)
  if (cancel)
    return Promise.resolve(
      playing.get(cancel[1])?.withdraw(cancel[2])
        ? json(200, {})
        : json(409, { error: { code: 'turn_not_cancellable', message: 'The agent has already read the message.' } }),
    )
  if (/^\/sessions\/[^/]+\/connections\/[^/]+$/.test(path)) return Promise.resolve(json(200, {}))
  const file = attachment(path, init)
  if (file) return Promise.resolve(file)
  if (interrupt) playing.get(interrupt[1])?.stop()
  if (turn && typeof init?.body === 'string') {
    const body = JSON.parse(init.body) as {
      id: string
      input: string
      ifBusy?: string
    }
    const running = playing.get(turn[1])
    // The demo sends no session rows, so the store may think it idle: a reply
    // to a running turn steers it. An interrupt then stops it, and the next
    // turn starts from every message waiting, this one last, as the runner's does.
    if (running) {
      running.steer(body.id, body.input)
      if (body.ifBusy === 'interrupt') running.stop()
    } else play(turn[1], body.id, body.input)
  }
  // Accepted: the SDK's queue sends the next write once this one is answered.
  if (turn || interrupt) return Promise.resolve(json(200, {}))
  return new Promise<Response>(() => {})
}

function channel(): Channel {
  let frame: (f: ServerFrame) => void = () => {}
  toSocket = (f) => frame(f)
  return {
    send(f) {
      if (f.t !== 'hello') return
      const { org, subject } = recording.principal
      const ready: ServerFrame = {
        t: 'ready',
        connectionId: 'demo',
        protocol: 1,
        org,
        subject,
        expiresAt: '2100-01-01T00:00:00Z',
        limits: {},
      }
      queueMicrotask(() => frame(ready))
    },
    onFrame(cb) {
      frame = cb
    },
    onState(cb) {
      queueMicrotask(() => cb('open'))
    },
    close() {},
  }
}

export function demoHost(o: {
  base: string
  empty?: boolean
  long?: DemoShape
  schedules?: boolean
  bots?: 'bot' | 'published'
  platform?: Host['platform']
}): Host {
  long = o.long
    ? { sid: LONG, events: demoLog(LONG, o.long, recording.principal.subject) }
    : null
  const recorded = (replies['/feed'] as { rows: Row[]; version: number })
  const pull = recorded.rows.find((r) => r.kind === 'result')!
  const like = recorded.rows.find((r): r is SessionRow => r.kind === 'session' && r.id === 'cs_demo0nodeup0000')!
  bots = o.bots ? demoBot({ like, version: recorded.version, published: o.bots === 'published', edit: new URLSearchParams(location.search).get('edit') }) : null
  schedules = o.schedules
    ? demoSchedules({
        like,
        pull: { sessionId: pull.sessionId, resultId: pull.id },
        version: recorded.version,
      })
    : null
  return {
    platform: o.platform ?? 'web',
    demo: true,
    principal: recording.principal,
    connections: '/managed-agents/connections',
    name: 'Igor',
    orgName: demoPeople.org,
    people: demoMembers,
    api: {
      fetch: (path, init) =>
        (init?.method ?? 'GET') === 'GET'
          ? (signedUrl(path) ?? sharedRead(path) ?? read(path, !!o.empty))
          : write(path, init),
      uploadTo: (url, req) => upload(url, req),
    },
    connect: channel,
    location: urlLocation(o.base),
    ...(o.platform === 'desktop' ? {} : { link: urlLink(o.base), inspect: (thread: string | null, at?: { seq?: number | null; call?: string | null }) => openInspect(o.base, thread, at) }),
    ...browserParts(),
    ...(o.platform === 'desktop' ? { appUpdate: demoUpdate() } : {}),
  }
}

// `?update=3`: the desktop app three releases behind.
function demoUpdate(): Host['appUpdate'] {
  const behind = Number(new URLSearchParams(window.location.search).get('update'))
  return {
    on(cb) {
      cb(behind ? { version: '0.7.0', by: 'restart', behind } : null)
      return () => {}
    },
    install() {},
  }
}
