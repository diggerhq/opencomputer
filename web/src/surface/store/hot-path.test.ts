import { describe, expect, it } from 'vitest'
import type { ApiEvent, Delta } from '@opencomputer/sdk/computer'
import { appTurnFact, hotPathMeter, lagBucket, type AppTurn } from './hot-path'

// This page's clock runs 1000 ms behind Live's (offset +1000); the runner's agrees with Live's.
function setup(
  clock: { offset: number; rtt: number } | null = { offset: 1000, rtt: 40 },
) {
  const s = { now: 0 }
  const paints: (() => void)[] = []
  const reports: AppTurn[] = []
  const m = hotPathMeter({
    now: () => s.now,
    afterPaint: (fn) => paints.push(fn),
    clock: () => clock,
    report: (t) => reports.push(t),
  })
  const paint = (at: number) => (
    (s.now = at),
    paints.splice(0).forEach((fn) => fn())
  )
  return { m, s, paint, reports }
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
        deltas: 2,
        lagN: 2,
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
    t.m.delta('cs_1', delta({ text: 'a', at: 0 }))
    t.m.applied()
    t.paint(100)
    // The model went quiet (a tool ran): new text 3 s later, shown at once, is no stall.
    t.m.delta('cs_1', delta({ text: 'b', offset: 1, at: 3000 }))
    t.m.applied()
    t.paint(3100)
    // Text made at 3200 not painted until 4500: 1.3 s waiting.
    t.m.delta('cs_1', delta({ text: 'c', offset: 2, at: 3200 }))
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
      hops: { paint: 50, runner: undefined },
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
      lagN: 2,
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
})
