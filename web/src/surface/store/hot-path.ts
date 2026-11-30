import type { ApiEvent, Delta } from '@opencomputer/sdk/computer'

// The hot-path meter in the browser (design 022, 8.2; work 150, piece 1):
// per turn, how soon the person saw what the agent made. Slack's side is
// metered by the runner (computer/src/runner/surface-meter.ts) from the same
// stamp: a text delta's `at`, made once where the runner hears it.
//
// - First sign of life: the person sends → the turn painted as accepted (its
//   `message.received`). Only for a turn sent from this page.
// - First text: the turn's first text delta made → painted. Only for a turn
//   sent from this page, so its first delta is the turn's first.
// - Text lag: each text delta made → painted, counted in LAG_EDGES's buckets,
//   the same buckets Slack's writes are read in (hot_path.pipe).
// - Stalls: a paint of a turn's text that came over STALL_MS after the text
//   was waiting to be shown (made, and the previous paint done).
// - Each hop's delay, per delta, the turn's median: the runner (made → the host
//   sent it), the host (→ the Computer received it), the Computer (→ Live sent
//   it), Live (→ this page received it) and the paint (→ painted).
//
// Clocks: `at` and `h` are the runner machine's, `c` and `l` Cloudflare's, the
// rest this page's, placed on Live's clock by `clock()` (the client's offset,
// from `hello` to `ready`). Without it nothing is timed across machines.
//
// Painted means the frame after the store took the text in (`afterPaint`).
// Nothing of the text, the input or a file leaves: only times and counts.

export const LAG_EDGES = [
  25, 50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000,
] as const
export const STALL_MS = 1000
// A turn not ended in this long is forgotten unreported.
const FORGET_MS = 30 * 60_000

export interface AppTurn {
  session: string
  turn: string
  firstSignMs?: number
  firstTextMs?: number
  // Text deltas painted, and those timed (a clock was known).
  deltas: number
  lagN: number
  // Counts per bucket: `le` an edge of LAG_EDGES (above the previous), and `gt` the last.
  lag: Record<string, number>
  stalls: number
  stallMaxMs: number
  hops: {
    runner?: number
    host?: number
    computer?: number
    live?: number
    paint?: number
  }
  clockRttMs?: number
}

export interface HotPathDeps {
  // This page's clock, epoch ms.
  now(): number
  afterPaint(fn: () => void): void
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
  seenText: boolean
  deltas: number
  lag: number[]
  stalls: number
  stallMaxMs: number
  lastPaint?: number
  hops: {
    runner: number[]
    host: number[]
    computer: number[]
    live: number[]
    paint: number[]
  }
  started: number
  ended: boolean
}

const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined
  const s = [...xs].sort((a, b) => a - b)
  return Math.round(s[Math.floor((s.length - 1) / 2)])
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
        lag: [],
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
      t.hops.paint.push(paint - received)
      if (x.at === undefined || !clock) continue
      const lag = paint + clock.offset - x.at
      t.lag.push(lag)
      if (first && t.sentAt !== undefined && x.offset === 0)
        t.firstTextMs = Math.round(lag)
      const h = x.hops
      if (h?.h !== undefined) t.hops.runner.push(h.h - x.at)
      if (h?.h !== undefined && h.c !== undefined) t.hops.host.push(h.c - h.h)
      if (h?.c !== undefined && h.l !== undefined)
        t.hops.computer.push(h.l - h.c)
      if (h?.l !== undefined) t.hops.live.push(received + clock.offset - h.l)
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
    if (!t.deltas && t.firstSignMs === undefined) return
    const lag: Record<string, number> = {}
    for (const ms of t.lag) lag[lagBucket(ms)] = (lag[lagBucket(ms)] ?? 0) + 1
    const clock = d.clock()
    d.report({
      session: t.session,
      turn: id,
      firstSignMs: t.firstSignMs,
      firstTextMs: t.firstTextMs,
      deltas: t.deltas,
      lagN: t.lag.length,
      lag,
      stalls: t.stalls,
      stallMaxMs: t.stallMaxMs,
      hops: {
        runner: median(t.hops.runner),
        host: median(t.hops.host),
        computer: median(t.hops.computer),
        live: median(t.hops.live),
        paint: median(t.hops.paint),
      },
      clockRttMs: clock ? Math.round(clock.rtt) : undefined,
    })
  }

  return {
    // The person sent `turnId` from this page.
    sent(session: string, turnId: string) {
      turnOf(session, turnId).sentAt = d.now()
    },
    // A text delta arrived (before the store takes it in).
    delta(session: string, x: Delta) {
      if (x.type !== 'message.delta') return
      turnOf(session, x.turnId)
      arrived.push({ d: x, received: d.now() })
    },
    // The store took in the deltas that arrived: they show at the next paint.
    applied() {
      if (!arrived.length) return
      const batch = arrived
      arrived = []
      d.afterPaint(() => painted(batch, d.now()))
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
          t.firstSignMs === undefined
        ) {
          const sentAt = t.sentAt
          d.afterPaint(() => (t.firstSignMs = Math.round(d.now() - sentAt)))
        } else if (
          e.type === 'turn.completed' ||
          e.type === 'turn.failed' ||
          e.type === 'turn.cancelled'
        ) {
          const id = e.turnId
          // After the paint, so deltas applied before it are counted.
          d.afterPaint(() => end(id))
        }
      }
    },
  }
}

export type HotPathMeter = ReturnType<typeof hotPathMeter>

// The fact `POST /telemetry` takes: `app.turn`, its data flat (scalars only, no unknown time left as null).
export function appTurnFact(t: AppTurn): {
  name: 'app.turn'
  data: Record<string, string | number>
} {
  const data: Record<string, string | number> = {
    session_id: t.session,
    turn_id: t.turn,
    deltas: t.deltas,
    lag_n: t.lagN,
    stalls: t.stalls,
    stall_max_ms: t.stallMaxMs,
  }
  if (t.firstSignMs !== undefined) data.first_sign_ms = t.firstSignMs
  if (t.firstTextMs !== undefined) data.first_text_ms = t.firstTextMs
  if (t.clockRttMs !== undefined) data.clock_rtt_ms = t.clockRttMs
  for (const [k, n] of Object.entries(t.lag)) data[`lag_${k}`] = n
  for (const [k, ms] of Object.entries(t.hops))
    if (ms !== undefined) data[`hop_${k}_ms`] = ms
  return { name: 'app.turn', data }
}
