import { describe, expect, it } from 'vitest'
import { appLoadFact, LOAD_WAITS, loadMeter, type AppLoad } from './load-meter'
import {
  APP_LOAD_NUMBERS,
  APP_LOAD_WAITS,
} from '../../../services/managed-agents/src/telemetry/app-turn'

function setup() {
  const s = { now: 0 }
  const paints: (() => void)[] = []
  const reports: AppLoad[] = []
  const m = loadMeter({
    now: () => s.now,
    afterPaint: (fn) => paints.push(fn),
    report: (l) => reports.push(l),
  })
  const at = (ms: number) => (s.now = ms)
  const paint = (ms: number) => (at(ms), paints.splice(0).forEach((fn) => fn()))
  return { m, at, paint, reports }
}

describe('loadMeter', () => {
  it('splits the placeholders by what they waited on, and times shell, list and thread', () => {
    const t = setup()
    t.m.page({ scriptMs: 120, reload: true, entryCached: true })
    t.at(130)
    const me = t.m.placeholder('me')
    t.at(300)
    t.m.me(false)
    // One placeholder replaced by the next in the same commit.
    me()
    const chunk = t.m.placeholder('chunk')
    t.paint(316)
    t.at(500)
    chunk()
    const host = t.m.placeholder('host')
    t.paint(516)
    t.at(700)
    host()
    t.m.shell()
    t.m.list(true)
    expect(t.reports).toHaveLength(0)
    t.paint(716)
    // Waiting for the thread.
    expect(t.reports).toHaveLength(0)
    t.m.thread({ ms: 760, held: true })
    expect(t.reports).toEqual([
      {
        waits: { me: 186, home: 0, chunk: 216, host: 216, surface: 0, list: 0 },
        placeholderMs: 716,
        scriptMs: 120,
        meMs: 300,
        meHeld: false,
        shellMs: 716,
        listMs: 716,
        listHeld: true,
        threadMs: 760,
        threadHeld: true,
        reload: true,
        entryCached: true,
      },
    ])
    // Once a page.
    t.m.thread(null)
    t.m.placeholder('list')()
    t.paint(900)
    expect(t.reports).toHaveLength(1)
  })

  it("waits for the list's own placeholder, and reports a load with no thread open", () => {
    const t = setup()
    t.m.me(true)
    t.m.shell()
    t.m.thread(null)
    const bars = t.m.placeholder('list')
    t.paint(40)
    expect(t.reports).toHaveLength(0)
    t.at(400)
    bars()
    t.m.list(false)
    t.paint(416)
    expect(t.reports).toHaveLength(1)
    expect(t.reports[0]).toMatchObject({
      meHeld: true,
      shellMs: 40,
      listMs: 416,
      listHeld: false,
      threadMs: null,
      placeholderMs: 416,
    })
    expect(t.reports[0].waits.list).toBe(416)
  })

  it('reports nothing for a load nobody watched', () => {
    const t = setup()
    t.m.shell()
    t.m.list(true)
    t.m.abandon()
    t.m.thread(null)
    t.paint(50)
    expect(t.reports).toHaveLength(0)
  })

  it('sends only keys the service takes, numbers, and the session only when one was open', () => {
    expect([...LOAD_WAITS]).toEqual([...APP_LOAD_WAITS])
    const l: AppLoad = {
      waits: { me: 0, home: 0, chunk: 10.4, host: 0, surface: 0, list: 0 },
      placeholderMs: 10,
      scriptMs: 5,
      meMs: 6,
      meHeld: true,
      shellMs: 12,
      listMs: 12,
      listHeld: true,
      threadMs: 30,
      threadHeld: false,
      reload: false,
      entryCached: true,
    }
    const withThread = appLoadFact(l, 'cs_1').data
    expect(withThread.session_id).toBe('cs_1')
    const numbers: Record<string, unknown> = { ...withThread }
    delete numbers.session_id
    expect(Object.keys(numbers).sort()).toEqual([...APP_LOAD_NUMBERS].sort())
    expect(Object.values(numbers).every((v) => Number.isInteger(v))).toBe(true)
    const home = appLoadFact({ ...l, threadMs: null }, null).data
    expect(home).not.toHaveProperty('session_id')
    expect(home).not.toHaveProperty('thread_ms')
  })
})
