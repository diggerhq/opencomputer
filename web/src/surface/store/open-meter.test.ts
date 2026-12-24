import { describe, expect, it } from 'vitest'
import { appOpenFact, openMeter, type AppOpen } from './open-meter'
import { APP_OPEN_KEYS } from '../../../../services/managed-agents/src/telemetry/app-turn'

function setup() {
  const s = { now: 1000, visible: true, states: {} as Record<string, 'loaded' | 'waiting' | 'gone'> }
  const paints: (() => void)[] = []
  const reports: AppOpen[] = []
  const m = openMeter({
    now: () => s.now,
    afterPaint: (fn) => paints.push(fn),
    visible: () => s.visible,
    state: (sid) => s.states[sid] ?? 'waiting',
    report: (o) => reports.push(o),
  })
  const paint = (at: number) => ((s.now = at), paints.splice(0).forEach((fn) => fn()))
  return { m, s, paint, reports }
}

describe('openMeter', () => {
  it('times a click to the paint, of a thread held here and of one that had to be read', () => {
    const t = setup()
    t.s.states.cs_1 = 'loaded'
    t.m.at('cs_1')
    t.paint(1016)
    t.m.at('cs_2')
    t.m.changed()
    t.paint(1100)
    expect(t.reports).toHaveLength(1)
    t.s.states.cs_2 = 'loaded'
    t.m.changed()
    t.m.changed()
    t.paint(1216)
    expect(t.reports).toEqual([
      { session: 'cs_1', shownMs: 16, held: true, pageLoad: false, left: false },
      { session: 'cs_2', shownMs: 200, held: false, pageLoad: false, left: false },
    ])
  })

  it('times a page opened at a thread from its navigation', () => {
    const t = setup()
    t.m.at('cs_1', { from: 200 })
    t.s.states.cs_1 = 'loaded'
    t.m.changed()
    t.paint(1500)
    expect(t.reports).toEqual([{ session: 'cs_1', shownMs: 1300, held: false, pageLoad: true, left: false }])
  })

  it('reports a thread left before it was painted as left, once', () => {
    const t = setup()
    t.m.at('cs_1')
    t.s.now = 4000
    t.m.at(null)
    t.s.states.cs_1 = 'loaded'
    t.m.changed()
    t.paint(5000)
    expect(t.reports).toEqual([{ session: 'cs_1', shownMs: 3000, held: false, pageLoad: false, left: true }])
  })

  it('leaves out a thread just started, one that is not there, and a page hidden meanwhile', () => {
    const t = setup()
    t.s.states = { cs_new: 'loaded', cs_gone: 'gone', cs_1: 'loaded' }
    t.m.at('cs_new', { started: true })
    t.m.at('cs_gone')
    t.m.at('cs_1')
    t.m.visibilityChanged()
    t.paint(9000)
    t.s.visible = false
    t.m.at('cs_new')
    t.paint(9100)
    expect(t.reports).toEqual([])
  })

  it('sends the keys the service’s table takes', () => {
    const { name, data } = appOpenFact({ session: 'cs_1', shownMs: 5, held: true, pageLoad: false, left: false })
    expect(name).toBe('app.open')
    expect(Object.keys(data)).toEqual([...APP_OPEN_KEYS])
    expect(data).toEqual({ session_id: 'cs_1', shown_ms: 5, held: 1, page_load: 0, left: 0 })
  })
})
