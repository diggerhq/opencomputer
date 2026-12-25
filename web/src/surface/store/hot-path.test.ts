import { describe, expect, it } from 'vitest'
import type { ApiEvent, Delta } from '@opencomputer/sdk/computer'
import { createStore } from 'zustand/vanilla'
import {
  appTurnFact,
  HOP_SAMPLES,
  hotPathMeter,
  LAG_EDGES,
  lagBucket,
  type AppTurn,
} from './hot-path'
import { watchConversations } from './conversations'
import type { Client } from '@opencomputer/sdk/computer'
import type { State } from './surface-state'
import { APP_TURN_KEYS } from '../../../../services/managed-agents/src/telemetry/app-turn'

// This page's clock runs 1000 ms behind Live's (offset +1000); the runner's agrees with Live's.
function setup(
  clock: { offset: number; rtt: number } | null = { offset: 1000, rtt: 40 },
) {
  const s = { now: 0, visible: true }
  const paints: (() => void)[] = []
  const reports: AppTurn[] = []
  const m = hotPathMeter({
    now: () => s.now,
    afterPaint: (fn) => paints.push(fn),
    visible: () => s.visible,
    clock: () => clock,
    report: (t) => reports.push(t),
  })
  const paint = (at: number) => (
    (s.now = at),
    paints.splice(0).forEach((fn) => fn())
  )
  const hide = (hidden: boolean) => (
    (s.visible = !hidden),
    m.visibilityChanged()
  )
  return { m, s, paint, reports, hide, paints }
}

const delta = (o: Partial<Delta> & { text: string }): Delta => ({
  session: 'cs_1',
  type: 'message.delta',
  turnId: 'tn_1',
  data: { blockId: 'b1', text: o.text },
  offset: 0,
  ...o,
})
const event = (type: string, turnId = 'tn_1') =>
  ({ type, turnId, seq: 1 }) as unknown as ApiEvent

describe('hotPathMeter', () => {
  it('times a sent turn: first sign, first text, each delta’s lag and each hop', () => {
    const t = setup()
    t.s.now = 100
    t.m.sent('cs_1', 'tn_1')
    t.s.now = 300
    t.m.events([event('message.received')])
    t.paint(316)
    // Made at 1500 (Live's clock, 500 here); the host sent it at 1545, the Computer took it at 1560, Live sent it at 1570.
    t.s.now = 590
    t.m.delta(
      'cs_1',
      delta({
        text: 'Hel',
        at: 1500,
        hops: { h: 1545, c: 1560, l: 1570 },
        whole: true,
      }),
    )
    t.m.applied()
    t.paint(650)
    t.s.now = 700
    t.m.delta(
      'cs_1',
      delta({
        text: 'lo',
        offset: 3,
        at: 1650,
        hops: { h: 1670, c: 1680, l: 1690 },
      }),
    )
    t.m.applied()
    t.paint(760)
    t.m.events([event('turn.completed')])
    t.paint(800)
    expect(t.reports).toEqual([
      {
        session: 'cs_1',
        turn: 'tn_1',
        firstSignMs: 216,
        firstTextMs: 150,
        // Sent at 100: the first text painted at 650, over at 760.
        answerMs: 550,
        doneMs: 660,
        sent: { newThread: false },
        deltas: 2,
        deltasHidden: 0,
        lagN: 2,
        lagNeg: 0,
        lag: { le_150: 2 },
        stalls: 0,
        stallMaxMs: 0,
        hops: { runner: 20, host: 10, computer: 10, live: 10, paint: 60 },
        clockRttMs: 40,
      },
    ])
  })

  it('counts a stall: text waited over a second after the last paint while it was there to show', () => {
    const t = setup({ offset: 0, rtt: 10 })
    t.m.delta('cs_1', delta({ text: 'a', at: 0, hops: { h: 0 } }))
    t.m.applied()
    t.paint(100)
    // The model went quiet (a tool ran): new text 3 s later, shown at once, is no stall.
    t.m.delta(
      'cs_1',
      delta({ text: 'b', offset: 1, at: 3000, hops: { h: 3000 } }),
    )
    t.m.applied()
    t.paint(3100)
    // Text made at 3200 not painted until 4500: 1.3 s waiting.
    t.m.delta(
      'cs_1',
      delta({ text: 'c', offset: 2, at: 3200, hops: { h: 3200 } }),
    )
    t.m.applied()
    t.paint(4500)
    t.m.events([event('turn.failed')])
    t.paint(4600)
    expect(t.reports[0]).toMatchObject({
      stalls: 1,
      stallMaxMs: 1300,
      firstTextMs: undefined,
      firstSignMs: undefined,
    })
  })

  it('times nothing across machines without Live’s clock, and reports nothing of a turn it never painted', () => {
    const t = setup(null)
    t.m.delta('cs_1', delta({ text: 'a', at: 0, hops: { h: 1, c: 2, l: 3 } }))
    t.m.applied()
    t.paint(50)
    t.m.events([event('turn.completed'), event('turn.completed', 'tn_2')])
    t.paint(60)
    expect(t.reports).toHaveLength(1)
    expect(t.reports[0]).toMatchObject({
      deltas: 1,
      lagN: 0,
      lag: {},
      hops: { paint: 50 },
    })
    // No clock, no stalls: the fact leaves them out rather than say none.
    expect(appTurnFact(t.reports[0]).data).not.toHaveProperty('stalls')
  })

  it('counts a negative lag as such, never as a fast one, and gives no first text from it', () => {
    const t = setup({ offset: -5000, rtt: 10 })
    t.m.sent('cs_1', 'tn_1')
    t.m.delta('cs_1', delta({ text: 'a', at: 100, hops: { h: 110 } }))
    t.m.applied()
    t.paint(200)
    t.m.events([event('turn.completed')])
    t.paint(210)
    expect(t.reports[0]).toMatchObject({ lagN: 1, lagNeg: 1, lag: {} })
    expect(t.reports[0].firstTextMs).toBeUndefined()
    expect(appTurnFact(t.reports[0]).data).toMatchObject({
      lag_n: 1,
      lag_neg: 1,
    })
  })

  it('counts and does not time a delta without the host’s stamp: an older host repeats a block’s first `at`', () => {
    const t = setup({ offset: 0, rtt: 10 })
    t.m.delta('cs_1', delta({ text: 'a', at: 0 }))
    t.m.delta('cs_1', delta({ text: 'b', offset: 1, at: 0 }))
    t.m.applied()
    t.paint(5000)
    t.m.events([event('turn.completed')])
    t.paint(5010)
    expect(t.reports[0]).toMatchObject({ deltas: 2, lagN: 0, stalls: 0 })
  })

  it('measures only a visible page: deltas that arrive hidden, or wait for a paint across a hidden spell, are counted, not timed', () => {
    const t = setup({ offset: 0, rtt: 10 })
    t.m.sent('cs_1', 'tn_1')
    // Waiting for a paint when the page is hidden; the frame fires when it is shown again, minutes later.
    t.m.delta('cs_1', delta({ text: 'a', at: 0, hops: { h: 0 } }))
    t.m.applied()
    t.hide(true)
    // Arrives while hidden: no frame is asked for, so nothing piles up.
    t.m.delta(
      'cs_1',
      delta({ text: 'b', offset: 1, at: 100, hops: { h: 100 } }),
    )
    t.m.applied()
    expect(t.paints).toHaveLength(1)
    t.hide(false)
    t.paint(300_000)
    t.m.delta(
      'cs_1',
      delta({ text: 'c', offset: 2, at: 300_100, hops: { h: 300_100 } }),
    )
    t.m.applied()
    t.paint(300_150)
    t.m.events([event('turn.completed')])
    t.paint(300_160)
    expect(t.reports[0]).toMatchObject({
      deltas: 1,
      deltasHidden: 2,
      lagN: 1,
      lag: { le_50: 1 },
      stalls: 0,
    })
    expect(t.reports[0].firstTextMs).toBeUndefined()
  })

  it('reports a turn that ends while the page is hidden without waiting for a frame', () => {
    const t = setup()
    t.hide(true)
    t.m.delta('cs_1', delta({ text: 'a', at: 0, hops: { h: 0 } }))
    t.m.applied()
    t.m.events([event('turn.completed')])
    expect(t.reports).toHaveLength(1)
    expect(t.reports[0]).toMatchObject({ deltas: 0, deltasHidden: 1, lagN: 0 })
  })

  it('ends a turn after the paint of its deltas still in the store’s buffer when it ended', () => {
    const t = setup()
    t.m.delta('cs_1', delta({ text: 'a', at: 1000, hops: { h: 1000 }, whole: true }))
    t.m.events([event('turn.completed')]) // the delta waits up to 50 ms to be applied
    t.paint(10)
    expect(t.reports).toHaveLength(0)
    t.m.applied()
    t.paint(60)
    expect(t.reports).toHaveLength(1)
    expect(t.reports[0]).toMatchObject({ deltas: 1, lagN: 1 })
  })

  it('times the answer of a reply that came whole, not of a subagent’s or an empty one', () => {
    const t = setup(null)
    const said = (data: object) => ({ ...event('message.completed'), data }) as unknown as ApiEvent
    t.m.sent('cs_1', 'tn_1', { newThread: true, typingMs: 900 })
    t.s.now = 1000
    t.m.events([said({ text: 'found it', parentCallId: 'c1' }), said({ text: '' })])
    t.paint(1010)
    t.m.events([said({ text: 'Done.' })])
    t.paint(2000)
    t.m.events([event('turn.completed')])
    t.paint(2010)
    expect(t.reports[0]).toMatchObject({ answerMs: 2000, doneMs: 2000, sent: { newThread: true, typingMs: 900 } })
  })

  it('reports a sent turn with no answer, and gives none to a reply that came while the page was hidden', () => {
    const t = setup(null)
    t.m.sent('cs_1', 'tn_1')
    t.hide(true)
    t.m.delta('cs_1', delta({ text: 'a' }))
    t.m.applied()
    t.hide(false)
    t.m.delta('cs_1', delta({ text: 'b', offset: 1 }))
    t.m.applied()
    t.paint(5000)
    t.m.events([event('turn.completed')])
    t.paint(5010)
    expect(t.reports[0].answerMs).toBeUndefined()
    expect(t.reports[0].doneMs).toBe(5000)
    t.m.sent('cs_1', 'tn_2')
    t.m.events([event('turn.failed', 'tn_2')])
    t.paint(5020)
    expect(t.reports[1]).toMatchObject({ turn: 'tn_2', doneMs: 0, deltas: 0 })
  })

  it('keeps each hop to the turn’s latest deltas', () => {
    const t = setup({ offset: 0, rtt: 10 })
    for (let i = 0; i < HOP_SAMPLES + 100; i++) {
      t.m.delta(
        'cs_1',
        delta({
          text: 'x',
          offset: i,
          at: i * 10,
          hops: { h: i * 10 + (i < 100 ? 1000 : 5) },
        }),
      )
      t.m.applied()
      t.paint(i * 10 + 20)
    }
    t.m.events([event('turn.completed')])
    t.paint(1e6)
    expect(t.reports[0]).toMatchObject({
      lagN: HOP_SAMPLES + 100,
      hops: { runner: 5 },
    })
  })

  it('buckets lag on the edges Slack’s writes are read in', () => {
    expect([0, 25, 26, 999, 1000, 10000, 10001].map(lagBucket)).toEqual([
      'le_25',
      'le_25',
      'le_50',
      'le_1000',
      'le_1000',
      'le_10000',
      'gt_10000',
    ])
  })

  it('flattens a turn into the fact `POST /telemetry` takes', () => {
    const fact = appTurnFact({
      session: 'cs_1',
      turn: 'tn_1',
      firstSignMs: 216,
      deltas: 2,
      deltasHidden: 0,
      lagN: 2,
      lagNeg: 0,
      lag: { le_150: 2 },
      stalls: 0,
      stallMaxMs: 0,
      hops: { runner: 40, paint: 60 },
    })
    expect(fact).toEqual({
      name: 'app.turn',
      data: {
        session_id: 'cs_1',
        turn_id: 'tn_1',
        first_sign_ms: 216,
        deltas: 2,
        lag_n: 2,
        lag_le_150: 2,
        stalls: 0,
        stall_max_ms: 0,
        hop_runner_ms: 40,
        hop_paint_ms: 60,
      },
    })
  })

  it('sends only keys the service’s table takes, and the buckets it counts', () => {
    const fact = appTurnFact({
      session: 'cs_1',
      turn: 'tn_1',
      firstSignMs: 1,
      firstTextMs: 1,
      answerMs: 1,
      doneMs: 1,
      sent: { newThread: true, typingMs: 1, prepareLeadMs: 1, prepareMs: 1, prepareWoke: true },
      deltas: 1,
      deltasHidden: 1,
      lagN: 1,
      lagNeg: 1,
      lag: Object.fromEntries(
        [...LAG_EDGES, 1e9].map((ms) => [lagBucket(ms), 1]),
      ),
      stalls: 1,
      stallMaxMs: 1,
      hops: { runner: 1, host: 1, computer: 1, live: 1, paint: 1 },
      clockRttMs: 1,
    })
    expect(Object.keys(fact.data).sort()).toEqual([...APP_TURN_KEYS].sort())
  })
})

describe('watchConversations and the meter', () => {
  it('meters only a delta whose text the store keeps', () => {
    const subs: ((d: Delta) => void)[] = []
    const stream = <T>(add?: (cb: (x: T) => void) => void) => ({
      subscribe: (cb: (x: T) => void) => (add?.(cb), () => {}),
    })
    const client = {
      events: () => stream(),
      deltas: () => stream<Delta>((cb) => subs.push(cb)),
    } as unknown as Client
    const store = createStore<State>(() => ({ convos: {} }) as unknown as State)
    const seen: Delta[] = []
    const meter = {
      delta: (_s: string, d: Delta) => seen.push(d),
      applied: () => {},
      events: () => {},
    }
    const { watch } = watchConversations({
      client,
      store,
      onServer: () => true,
      meter: meter as never,
    })
    watch('cs_1')
    // Starts mid-block with nothing held: dropped, the block comes whole later.
    subs[0](delta({ text: 'lo', offset: 3 }))
    subs[0](delta({ text: 'Hel', offset: 0 }))
    expect(seen.map((d) => d.data.text)).toEqual(['Hel'])
  })
})
