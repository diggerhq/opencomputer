import type { ApiEvent, Channel, Row, ServerFrame, SessionRow } from '@opencomputer/sdk/computer'
import type { Host, Location as HostLocation } from './host'
import { NOWHERE } from './host'
import recording from './demo-data.json'
import { FOCUS_FILES, FOCUS_WRITTEN, focusLogs } from './focus-fixture'
import { LIVE } from './sessions-fixture'
import { transcriptOf, WRITTEN } from './sessions-transcripts'

// The demo's sessions, live (`npm run dev:preview`): the running ones move
// through their steps (sessions-fixture.ts, LIVE) on one clock, so the in-depth
// view's last line and the transcript beside it say the same thing; and the
// `Host` the transcript reads, which answers the reads and writes of the
// conversation component (ui/SessionView.tsx) from the demo's rows and the
// logs of focus-fixture.ts and sessions-transcripts.ts. Focus and the
// in-depth view both read through it, so a session says the same in each.
// Nothing here reaches a server.

export const STEP_MS = 6500
const T0 = Date.now()

// Each session starts at its own point in its steps, so they do not all move at once.
const phase = (sid: string) => [...sid].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 9973, 7) % STEP_MS

// The step a running session is on at `t`: its number, its words, and when it began.
export function liveStep(sid: string, t = Date.now()): { i: number; title: string; at: number } | null {
  const list = LIVE[sid]
  if (!list?.length) return null
  const p = phase(sid)
  const i = Math.floor((t - T0 + p) / STEP_MS)
  return { i, title: list[((i % list.length) + list.length) % list.length], at: T0 - p + i * STEP_MS }
}

export const LIVE_SESSIONS = Object.keys(LIVE)

// Tells `doing` each running session's step as it changes, and `touch` every
// few minutes that each is still active. Returns its stop.
export function runLive(o: { alive(sid: string): boolean; doing(sid: string, what: string | null): void; touch(sid: string): void }): () => void {
  const at = new Map<string, number>()
  const tick = () => {
    for (const sid of LIVE_SESSIONS) {
      const step = liveStep(sid)
      if (!step) continue
      if (!o.alive(sid)) {
        if (at.has(sid)) o.doing(sid, null)
        at.delete(sid)
        continue
      }
      if (at.get(sid) === step.i) continue
      at.set(sid, step.i)
      o.doing(sid, step.title)
    }
  }
  tick()
  const steps = setInterval(tick, 400)
  const touch = setInterval(() => LIVE_SESSIONS.forEach((sid) => o.alive(sid) && o.touch(sid)), 3 * 60_000)
  return () => {
    clearInterval(steps)
    clearInterval(touch)
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// What a session says back to a line sent to it, by a word in the line.
export function answerTo(input: string): string {
  if (/\b(vercel|devrel)\b/i.test(input))
    return 'Thanks. I wrote to Lee Robinson directly with the four-line note and the booking link, and marked Vercel as “contacted, named person” in the tracker. I will say here when he answers.'
  if (/\bramp\b/i.test(input)) return 'Sent to Ramp: SSO in two weeks, a pilot workspace ready the day it ships, and a 30-minute check-in on the 9th.'
  if (/\b(soak|flag|5%|percent)\b/i.test(input)) return 'Understood. I will keep watching the soak test and post the numbers here at the four-hour mark.'
  if (/\?\s*$/.test(input.trim())) return 'Good question. From what I have so far: the tracker has the latest on every team, and nothing is waiting on you apart from the asks on the right.'
  return 'Got it. I folded that into the plan and will say here when it is done.'
}

// A session's log as the host serves it: its events, when it ends, and the turn still running.
interface Written {
  events: ApiEvent[]
  t: number
  running: string | null
}

// The turn a log leaves open, if any.
function openTurn(events: readonly ApiEvent[]): string | null {
  let turn: string | null = null
  for (const e of events) {
    if (e.type === 'turn.started') turn = e.turnId
    else if (e.turnId === turn && (e.type === 'turn.completed' || e.type === 'turn.failed' || e.type === 'turn.cancelled')) turn = null
  }
  return turn
}

// What the conversation host tells the demo it was asked to do.
export interface ConversationActs {
  // The person allowed or denied a harness approval in the transcript.
  answered(sid: string, ask: string, allow: boolean): void
  // A turn the host played for a line sent in the transcript's box ran, and ended with this reply.
  replied(sid: string, input: string, phase: 'working' | 'replied', reply?: string): void
  stopped(sid: string): void
}

export interface ConversationHost extends Host {
  // The demo's rows changed: the feed moves on.
  rows(rows: readonly Row[]): void
  // A running session stopped from the table's menu.
  stop(sid: string): void
  close(): void
}

type Log = { seq: number; cursor: string; turn: string | null; step: number | null; watched: boolean; replying: boolean }

// The feed's rows for the conversation component: the demo's sessions and
// results, each session placed (the today's view needs a `place` row to show it).
function feedRows(rows: readonly Row[]): Row[] {
  const out: Row[] = []
  for (const r of rows) {
    if (r.kind === 'result') out.push(r)
    if (r.kind !== 'session') continue
    out.push(r)
    out.push({
      kind: 'place',
      id: r.id,
      version: r.version,
      sessionId: r.id,
      trackId: null,
      position: Date.parse(r.createdAt) || 0,
      placedBy: 'user:usr_maya',
      parentSession: r.parentSession,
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
    } as unknown as Row)
    out.push({ kind: 'read', id: r.id, version: 1, member: 'usr_maya', sessionId: r.id, readSeq: 1_000_000 } as unknown as Row)
  }
  return out
}

export function demoConversations(o: {
  principal: { org: string; subject: string }
  name: string
  rows(): readonly Row[]
  acts: ConversationActs
}): ConversationHost {
  const { org, subject } = o.principal
  let version = 1
  let frame: (f: ServerFrame) => void = () => {}
  const logs = new Map<string, Log>()
  // The logs focus-fixture.ts writes, made once, on the first read.
  let focus: Record<string, ApiEvent[]> | null = null
  // A session's log: the ones written by hand first (focus's, then the
  // in-depth view's), then focus's drawn from a piece of work's rows, then one
  // made from the session's row.
  const written = (s: SessionRow, now: number): Written => {
    focus ??= focusLogs(o.rows(), now)
    const fromFocus = (events: ApiEvent[]): Written => ({ events, t: Date.parse(events[events.length - 1]?.createdAt ?? '') || now, running: openTurn(events) })
    if (FOCUS_WRITTEN.includes(s.id) && focus[s.id]) return fromFocus(focus[s.id])
    if (WRITTEN.includes(s.id) || !focus[s.id]?.length) return transcriptOf(s, now)
    return fromFocus(focus[s.id])
  }
  const session = (sid: string) => o.rows().find((r): r is SessionRow => r.kind === 'session' && r.id === sid)
  const running = (sid: string) => {
    const s = session(sid)
    return !!s && (s.status === 'running' || s.status === 'starting')
  }

  const send = (sid: string, events: Omit<ApiEvent, 'id' | 'seq' | 'sessionId' | 'createdAt'>[]) => {
    const log = logs.get(sid)
    if (!log || !events.length) return
    const from = log.cursor
    const out = events.map((e) => ({ ...e, id: `ev_${sid}_live_${++log.seq}`, seq: log.seq, sessionId: sid, createdAt: new Date().toISOString() }))
    log.cursor = `e1.0.${log.seq}`
    frame({ t: 'events', session: sid, from, to: log.cursor, events: out })
  }
  const ev = (log: Log, type: string, data: Record<string, unknown> = {}, turn?: string | null) => ({ type, turnId: turn !== undefined ? turn : log.turn, actor: null, data })
  const stream = async (sid: string, text: string) => {
    const log = logs.get(sid)
    if (!log) return
    const blockId = `blk_${sid}_${log.seq}_live`
    let offset = 0
    for (const w of text.match(/\S+\s*/g) ?? []) {
      frame({ t: 'delta', session: sid, type: 'message.delta', turnId: log.turn ?? '', data: { blockId, text: w }, offset })
      offset += w.length
      await sleep(22)
    }
    send(sid, [ev(log, 'message.completed', { blockId, text, parentCallId: null })])
  }
  const callOf = (sid: string, i: number) => `call_${sid.slice(3)}_live_${i}`

  // The live steps a running session took before it was opened, as events.
  const tail = (sid: string, start: number, seq: number, turn: string | null): { events: ApiEvent[]; step: number | null } => {
    const now = Date.now()
    const cur = liveStep(sid, now)
    if (!cur || !turn) return { events: [], step: null }
    const events: ApiEvent[] = []
    const push = (type: string, data: Record<string, unknown>, at: number) =>
      events.push({ id: `ev_${sid}_tail_${seq + events.length + 1}`, seq: seq + events.length + 1, sessionId: sid, createdAt: new Date(at).toISOString(), turnId: turn, type, actor: null, data })
    for (let i = Math.max(cur.i - 6, 0); i <= cur.i; i++) {
      const at = cur.at - (cur.i - i) * STEP_MS
      if (at < start) continue
      const title = LIVE[sid][((i % LIVE[sid].length) + LIVE[sid].length) % LIVE[sid].length]
      const data = { callId: callOf(sid, i), toolName: 'Bash', title, parentCallId: null }
      push('tool.started', data, at)
      if (i < cur.i) push('tool.completed', data, at + STEP_MS - 400)
    }
    return { events, step: cur.i }
  }

  // Each open running session's next step, on the shared clock.
  const ticker = setInterval(() => {
    for (const [sid, log] of logs) {
      if (!log.watched || log.step === null || log.replying || !log.turn) continue
      if (!running(sid)) continue
      const cur = liveStep(sid)
      if (!cur || cur.i === log.step) continue
      const done = { callId: callOf(sid, log.step), toolName: 'Bash', title: '', parentCallId: null }
      log.step = cur.i
      send(sid, [ev(log, 'tool.completed', done), ev(log, 'tool.started', { callId: callOf(sid, cur.i), toolName: 'Bash', title: cur.title, parentCallId: null })])
    }
  }, 400)

  const events = (sid: string): Response => {
    const s = session(sid)
    if (!s) return json(404, { error: { code: 'session_not_found', message: 'No such session.' } })
    const log = written(s, Date.now())
    const goes = running(sid) && !!LIVE[sid] && !!log.running
    // The live steps take over from a step the log leaves running.
    const last = log.events[log.events.length - 1]
    const kept = goes && last?.type === 'tool.started' ? log.events.slice(0, -1) : log.events
    const live = goes ? tail(sid, log.t, kept.length, log.running) : { events: [], step: null }
    const all = [...kept, ...live.events]
    logs.set(sid, { seq: all.length, cursor: `e1.0.${all.length}`, turn: log.running, step: live.step, watched: true, replying: false })
    return json(200, { events: all, cursor: `e1.0.${all.length}`, lastSeq: all.length, hasMore: false, syncedAt: new Date().toISOString(), earlierTurns: [] })
  }

  // A line sent in the transcript's box: steered into a running turn, or a short turn of its own.
  const turn = async (sid: string, id: string, input: string) => {
    const log = logs.get(sid)
    if (!log) return
    const me = { id: subject, name: null, via: 'app', client: null }
    const reply = answerTo(input)
    if (log.turn) {
      send(sid, [{ type: 'message.received', turnId: log.turn, actor: me, data: { input, ifBusy: 'steer', delivery: 'steered', messageId: id } }])
      const seq = log.seq
      await sleep(1800)
      send(sid, [ev(log, 'turn.steered', { messageSeq: seq })])
      log.replying = true
      await sleep(500)
      await stream(sid, reply)
      log.replying = false
      o.acts.replied(sid, input, 'replied', reply)
      return
    }
    log.turn = id
    o.acts.replied(sid, input, 'working')
    send(sid, [
      { type: 'message.received', turnId: id, actor: me, data: { input, ifBusy: 'queue', delivery: 'queued', messageId: id } },
      ev(log, 'session.status_changed', { from: 'idle', to: 'running' }, null),
      ev(log, 'turn.started', { turn: { trigger: 'message' } }),
    ])
    await sleep(900)
    send(sid, [ev(log, 'reasoning.completed', { text: '', redacted: true, durationMs: 900 })])
    for (const [i, title] of ['Read what changed since the last turn', 'Check the work\'s notes'].entries()) {
      const data = { callId: `call_${id}_${i}`, toolName: 'Bash', title, parentCallId: null }
      send(sid, [ev(log, 'tool.started', data)])
      await sleep(900)
      send(sid, [ev(log, 'tool.completed', data)])
    }
    await stream(sid, reply)
    send(sid, [ev(log, 'turn.completed'), ev(log, 'session.status_changed', { from: 'running', to: 'idle' }, null)])
    log.turn = null
    o.acts.replied(sid, input, 'replied', reply)
  }

  const answer = async (sid: string, askId: string, allow: boolean) => {
    const log = logs.get(sid)
    // The ask is read before the act takes it off the session's row.
    const ask = session(sid)?.asks.find((a) => a.id === askId)
    o.acts.answered(sid, askId, allow)
    if (!log) return
    if (ask) send(sid, [ev(log, 'ask.closed', { ask: { ...ask, status: allow ? 'answered' : 'declined', answer: { decision: allow ? 'allow' : 'deny' }, closedAt: new Date().toISOString() } })])
    if (!allow) {
      await stream(sid, 'Understood: I will not touch the replica. I will check the totals from the exported CSVs instead, which takes longer.')
      return
    }
    const named = ask?.approval?.title
    const title = typeof named === 'string' ? named : 'Run the command'
    const data = { callId: `call_${askId}`, toolName: 'Bash', title, parentCallId: null }
    send(sid, [ev(log, 'tool.started', data)])
    await sleep(5200)
    send(sid, [ev(log, 'tool.completed', data)])
    await stream(sid, 'The backfill ran against the replica: 1,418 November invoices re-rendered, and every total matches Stripe to the cent, the six prorated ones included.')
  }

  const stop = (sid: string) => {
    const log = logs.get(sid)
    if (!log?.turn) return
    send(sid, [ev(log, 'turn.cancelled', { reason: 'interrupted', forced: false, input: null }), ev(log, 'session.status_changed', { from: 'running', to: 'idle' }, null)])
    log.turn = null
    log.step = null
  }

  const write = (path: string, init?: RequestInit): Response => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    const t = /^\/sessions\/([^/]+)\/turns$/.exec(path)
    const str = (v: unknown, or: string) => (typeof v === 'string' ? v : or)
    if (t) void turn(t[1], str(body.id, `tn_${Date.now()}`), str(body.input, ''))
    const a = /^\/sessions\/([^/]+)\/asks\/([^/]+)\/answer$/.exec(path)
    if (a) void answer(a[1], a[2], body.decision !== 'deny')
    const i = /^\/sessions\/([^/]+)\/interrupt$/.exec(path)
    if (i) {
      stop(i[1])
      o.acts.stopped(i[1])
    }
    return json(200, {})
  }

  const feed = (after: string | null) => {
    const to = `f1.${version}`
    return json(200, { protocol: 1, org, subject, from: after, to, more: false, rows: feedRows(o.rows()), gone: [], version, counts: { earlier: 0, trackEarlier: {} } })
  }

  const read = (path: string): Response => {
    const url = new URL(path, 'http://demo')
    if (url.pathname === '/feed') return feed(url.searchParams.get('after'))
    const m = /^\/sessions\/([^/]+)\/events$/.exec(url.pathname)
    if (m) {
      const after = url.searchParams.get('after')
      const log = logs.get(m[1])
      if (after !== null && log) return json(200, { events: [], cursor: log.cursor, hasMore: false })
      return events(m[1])
    }
    const file = /^\/work\/results\/([^/]+)\/file$/.exec(url.pathname)
    if (file && FOCUS_FILES[file[1]] !== undefined) return new Response(FOCUS_FILES[file[1]], { status: 200, headers: { 'content-type': 'text/markdown' } })
    if (url.pathname === '/capabilities') return json(200, recording.replies['/capabilities'])
    return json(404, { error: { code: 'not_found', message: 'Not in the demo.' } })
  }

  const channel = (): Channel => ({
    send(f) {
      if (f.t !== 'hello') return
      const ready: ServerFrame = { t: 'ready', connectionId: 'demo-sessions', protocol: 1, org, subject, expiresAt: '2100-01-01T00:00:00Z', limits: {} }
      queueMicrotask(() => frame(ready))
    },
    onFrame(cb) {
      frame = cb
    },
    onState(cb) {
      queueMicrotask(() => cb('open'))
    },
    close() {
      frame = () => {}
    },
  })

  // Where the conversation is open is the in-depth view's to say, so this host keeps no address.
  let here: HostLocation = NOWHERE
  return {
    platform: 'web',
    principal: o.principal,
    name: o.name,
    api: { fetch: (path, init) => Promise.resolve((init?.method ?? 'GET') === 'GET' ? read(path) : write(path, init)) },
    connect: channel,
    location: {
      get: () => here,
      set: (loc) => {
        here = loc
      },
      onChange: () => () => {},
    },
    notify() {},
    badge() {},
    openExternal(url) {
      window.open(url, '_blank', 'noopener')
    },
    onOpen() {},
    rows(rows) {
      const from = `f1.${version}`
      version++
      frame({ t: 'feed', from, to: `f1.${version}`, rows: feedRows(rows), gone: [], version })
    },
    stop,
    close() {
      clearInterval(ticker)
    },
  }
}
