import type { ApiEvent, Delta } from '@opencomputer/sdk/computer'
import type { Prepared } from './prepare'

// The hot-path meter in the browser (design 022, 8.2; work 150, piece 1):
// per turn, how soon the person saw what the agent made. Slack's side is
// metered by the runner (computer/src/runner/surface-meter.ts); both time text
// from the model's delta, the app from its `at`.
//
// - First sign of life: the person clicks send → the turn painted as accepted
//   (its `message.received`). Only for a turn sent from this page.
// - First text: the turn's first text delta made → painted. Only for a turn
//   sent from this page, so its first delta is the turn's first.
// - Answer: the person clicks send → the reply's first text painted, and done:
//   → its turn over. What they waited, all on this page's clock; only for a
//   turn sent from this page, and an answer only when it came to a visible one.
// - Before the send (prepare.ts): how long the message was typed, how long
//   ahead of it the thread's workspace was asked for, and whether that woke the
//   computer.
// - Text lag: each text delta made → painted, counted in LAG_EDGES's buckets,
//   the same buckets Slack's writes are read in (hot_path.pipe). A lag that
//   comes out negative (a clock off) is counted in `lagNeg`, never a bucket.
// - Stalls: a paint of a turn's text that came over STALL_MS after the text
//   was waiting to be shown (made, and the previous paint done). Only with a
//   clock: a turn with none reports no lag and no stalls.
// - Each hop's delay, the median of the turn's last HOP_SAMPLES deltas: the
//   runner (made → the host sent it), the host (→ the Computer received it),
//   the Computer (→ Live sent it), Live (→ this page received it) and the
//   paint (→ painted).
//
// Clocks: `at` and `h` are the runner machine's, `c` and `l` Cloudflare's, the
// rest this page's, placed on Live's clock by `clock()` (the client's, from
// pings on the open socket). Without it nothing is timed across machines. A
// delta without `h` came through an older host, whose frames repeat a block's
// first `at`: it is counted, not timed.
//
// Only a visible page is measured: a hidden one paints nothing (no animation
// frames), so its deltas are counted in `deltasHidden` and not timed, and so
// are those waiting for a paint when the page was hidden.
//
// Painted means the animation frame after the store took the text in
// (`afterPaint`), before that frame commits. Nothing of the text, the input
// or a file leaves: only times and counts.

// A copy of the service's APP_TURN_LAG_EDGES (services/managed-agents/src/telemetry/app-turn.ts), which
// the pipe holds too: web and the service share no package, so the copies stay and hot-path.test.ts pins
// this one to the service's (its one import from services/).
export const LAG_EDGES = [
  25, 50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000,
] as const
export const STALL_MS = 1000
// Each hop keeps the delays of this many of the turn's latest deltas.
export const HOP_SAMPLES = 256
// A turn not ended in this long is forgotten unreported.
const FORGET_MS = 30 * 60_000

type Hop = 'runner' | 'host' | 'computer' | 'live' | 'paint'
const HOPS: Hop[] = ['runner', 'host', 'computer', 'live', 'paint']

export interface AppTurn {
  session: string
  turn: string
  firstSignMs?: number
  firstTextMs?: number
  answerMs?: number
  doneMs?: number
  // Only of a turn sent from this page.
  sent?: Prepared & { newThread: boolean; typingMs?: number }
  // Text deltas painted, those that arrived while the page was hidden, and those timed (a clock was known).
  deltas: number
  deltasHidden: number
  lagN: number
  lagNeg: number
  // Counts per bucket: `le` an edge of LAG_EDGES (above the previous), and `gt` the last.
  lag: Record<string, number>
  stalls: number
  stallMaxMs: number
  hops: Partial<Record<Hop, number>>
  clockRttMs?: number
}

export interface HotPathDeps {
  // This page's clock, epoch ms.
  now(): number
  afterPaint(fn: () => void): void
  visible(): boolean
  clock(): { offset: number; rtt: number } | null
  report(t: AppTurn): void
}

interface Arrived {
  d: Delta
  received: number
}

interface Turn {
  session: string
  sentAt?: number
  firstSignMs?: number
  firstTextMs?: number
  answerMs?: number
  doneMs?: number
  sent?: AppTurn['sent']
  seenText: boolean
  deltas: number
  deltasHidden: number
  lagN: number
  lagNeg: number
  lag: Record<string, number>
  stalls: number
  stallMaxMs: number
  lastPaint?: number
  hops: Record<Hop, number[]>
  started: number
  ended: boolean
}

const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined
  const s = [...xs].sort((a, b) => a - b)
  return Math.round(s[Math.floor((s.length - 1) / 2)])
}

// The agent's own text, as the transcript shows it: not a subagent's, not an empty one.
const isReply = (e: ApiEvent): boolean => {
  const x = e.data as { text?: unknown; parentCallId?: unknown } | null
  return !!x?.text && !x.parentCallId
}

export const lagBucket = (ms: number): string => {
  const edge = LAG_EDGES.find((e) => ms <= e)
  return edge === undefined
    ? `gt_${LAG_EDGES[LAG_EDGES.length - 1]}`
    : `le_${edge}`
}

export function hotPathMeter(d: HotPathDeps) {
  const turns = new Map<string, Turn>()
  let arrived: Arrived[] = []
  // Turns that ended while some of their deltas had not been applied yet.
  let ending: string[] = []
  // Counts changes of visibility: a paint that comes after one was waited for across a hidden page.
  let shows = 0

  const turnOf = (session: string, id: string): Turn => {
    let t = turns.get(id)
    if (!t) {
      const now = d.now()
      for (const [k, o] of turns)
        if (now - o.started > FORGET_MS) turns.delete(k)
      t = {
        session,
        seenText: false,
        deltas: 0,
        deltasHidden: 0,
        lagN: 0,
        lagNeg: 0,
        lag: {},
        stalls: 0,
        stallMaxMs: 0,
        hops: { runner: [], host: [], computer: [], live: [], paint: [] },
        started: now,
        ended: false,
      }
      turns.set(id, t)
    }
    return t
  }

  const hop = (t: Turn, h: Hop, ms: number) => {
    const xs = t.hops[h]
    if (xs.length >= HOP_SAMPLES) xs.shift()
    xs.push(ms)
  }

  // Deltas that will not be painted while they are fresh: counted, not timed.
  const hidden = (batch: Arrived[]) => {
    for (const { d: x } of batch) {
      const t = turns.get(x.turnId)
      if (!t || t.ended) continue
      t.deltasHidden++
      t.seenText = true
    }
  }

  function painted(batch: Arrived[], paint: number) {
    const clock = d.clock()
    // The oldest text of each turn in this paint, on this page's clock: for stalls.
    const oldest = new Map<Turn, number>()
    for (const { d: x, received } of batch) {
      const t = turns.get(x.turnId)
      if (!t || t.ended) continue
      t.deltas++
      const first = !t.seenText
      t.seenText = true
      hop(t, 'paint', paint - received)
      if (first && t.sentAt !== undefined) t.answerMs ??= Math.round(paint - t.sentAt)
      const h = x.hops
      if (x.at === undefined || h?.h === undefined || !clock) continue
      const lag = paint + clock.offset - x.at
      t.lagN++
      if (lag < 0) t.lagNeg++
      else {
        const b = lagBucket(lag)
        t.lag[b] = (t.lag[b] ?? 0) + 1
        if (first && t.sentAt !== undefined && x.offset === 0)
          t.firstTextMs = Math.round(lag)
      }
      hop(t, 'runner', h.h - x.at)
      if (h.c !== undefined) hop(t, 'host', h.c - h.h)
      if (h.c !== undefined && h.l !== undefined) hop(t, 'computer', h.l - h.c)
      if (h.l !== undefined) hop(t, 'live', received + clock.offset - h.l)
      const made = x.at - clock.offset
      oldest.set(t, Math.min(made, oldest.get(t) ?? made))
    }
    for (const [t, made] of oldest) {
      const waited = paint - Math.max(made, t.lastPaint ?? made)
      if (waited > STALL_MS) {
        t.stalls++
        t.stallMaxMs = Math.max(t.stallMaxMs, Math.round(waited))
      }
      t.lastPaint = paint
    }
  }

  function end(id: string) {
    const t = turns.get(id)
    if (!t || t.ended) return
    t.ended = true
    turns.delete(id)
    if (!t.deltas && !t.deltasHidden && t.sentAt === undefined) return
    const clock = d.clock()
    const hops: AppTurn['hops'] = {}
    for (const h of HOPS) {
      const ms = median(t.hops[h])
      if (ms !== undefined) hops[h] = ms
    }
    d.report({
      session: t.session,
      turn: id,
      firstSignMs: t.firstSignMs,
      firstTextMs: t.firstTextMs,
      answerMs: t.answerMs,
      doneMs: t.doneMs,
      sent: t.sent,
      deltas: t.deltas,
      deltasHidden: t.deltasHidden,
      lagN: t.lagN,
      lagNeg: t.lagNeg,
      lag: t.lag,
      stalls: t.stalls,
      stallMaxMs: t.stallMaxMs,
      hops,
      clockRttMs: clock ? Math.round(clock.rtt) : undefined,
    })
  }

  // After the next paint; at once on a hidden page, which paints nothing until it is shown.
  const afterPaint = (fn: () => void) => (d.visible() ? d.afterPaint(fn) : fn())

  return {
    // The page was hidden or shown (`visibilitychange`).
    visibilityChanged() {
      shows++
    },
    // The person sent `turnId` from this page.
    sent(session: string, turnId: string, sent: AppTurn['sent'] = { newThread: false }) {
      const t = turnOf(session, turnId)
      t.sentAt = d.now()
      t.sent = sent
    },
    // A text delta the store keeps arrived (before the store takes it in).
    delta(session: string, x: Delta) {
      if (x.type !== 'message.delta') return
      turnOf(session, x.turnId)
      arrived.push({ d: x, received: d.now() })
    },
    // The store took in the deltas that arrived: they show at the next paint.
    applied() {
      const ends = ending
      ending = []
      if (arrived.length) {
        const batch = arrived
        arrived = []
        const gen = shows
        if (!d.visible()) hidden(batch)
        else
          d.afterPaint(() =>
            gen === shows && d.visible() ? painted(batch, d.now()) : hidden(batch),
          )
      }
      // A turn that ended with deltas still buffered ends after their paint.
      for (const id of ends) afterPaint(() => end(id))
    },
    // Events the store took in: a sent turn accepted, a turn ended.
    events(events: ApiEvent[]) {
      for (const e of events) {
        if (!e.turnId) continue
        const t = turns.get(e.turnId)
        if (!t) continue
        if (
          e.type === 'message.received' &&
          t.sentAt !== undefined &&
          t.firstSignMs === undefined &&
          d.visible()
        ) {
          const sentAt = t.sentAt
          const gen = shows
          d.afterPaint(() => {
            if (gen === shows && d.visible())
              t.firstSignMs = Math.round(d.now() - sentAt)
          })
        } else if (e.type === 'message.completed' && isReply(e)) {
          // A reply that came whole, with no delta before it.
          if (t.sentAt === undefined || t.seenText || t.answerMs !== undefined) continue
          if (!d.visible()) {
            t.seenText = true
            continue
          }
          const sentAt = t.sentAt
          const gen = shows
          d.afterPaint(() => {
            if (gen === shows && d.visible()) t.answerMs ??= Math.round(d.now() - sentAt)
          })
        } else if (
          e.type === 'turn.completed' ||
          e.type === 'turn.failed' ||
          e.type === 'turn.cancelled'
        ) {
          const id = e.turnId
          if (t.sentAt !== undefined) t.doneMs ??= Math.round(d.now() - t.sentAt)
          // After the paint, so deltas applied before it are counted; after the next
          // one when some of its deltas wait in the store's buffer (up to 50 ms).
          if (arrived.some((a) => a.d.turnId === id)) ending.push(id)
          else afterPaint(() => end(id))
        }
      }
    },
  }
}

export type HotPathMeter = ReturnType<typeof hotPathMeter>

// The fact `POST /telemetry` takes: `app.turn`, its data flat (scalars only,
// no unknown time left as null). Its keys are the service's table
// (services/managed-agents/src/telemetry/app-turn.ts); the test pins them.
export function appTurnFact(t: AppTurn): {
  name: 'app.turn'
  data: Record<string, string | number>
} {
  const data: Record<string, string | number> = {
    session_id: t.session,
    turn_id: t.turn,
    deltas: t.deltas,
    lag_n: t.lagN,
  }
  if (t.deltasHidden) data.deltas_hidden = t.deltasHidden
  if (t.lagNeg) data.lag_neg = t.lagNeg
  // Stalls are timed only with a clock: a turn without one says nothing of them.
  if (t.lagN) {
    data.stalls = t.stalls
    data.stall_max_ms = t.stallMaxMs
  }
  if (t.firstSignMs !== undefined) data.first_sign_ms = t.firstSignMs
  if (t.firstTextMs !== undefined) data.first_text_ms = t.firstTextMs
  if (t.answerMs !== undefined) data.answer_ms = t.answerMs
  if (t.doneMs !== undefined) data.done_ms = t.doneMs
  if (t.sent) {
    data.new_thread = Number(t.sent.newThread)
    if (t.sent.typingMs !== undefined) data.typing_ms = t.sent.typingMs
    if (t.sent.prepareLeadMs !== undefined) data.prepare_lead_ms = t.sent.prepareLeadMs
    if (t.sent.prepareMs !== undefined) data.prepare_ms = t.sent.prepareMs
    if (t.sent.prepareWoke !== undefined) data.prepare_woke = Number(t.sent.prepareWoke)
  }
  if (t.clockRttMs !== undefined) data.clock_rtt_ms = t.clockRttMs
  for (const [k, n] of Object.entries(t.lag)) data[`lag_${k}`] = n
  for (const [k, ms] of Object.entries(t.hops)) data[`hop_${k}_ms`] = ms
  return { name: 'app.turn', data }
}
