import { describe, expect, it, vi } from 'vitest'
import { PREPARE_EVERY_MS, preparer, typingMeter, type ComputerAhead } from './prepare'

const HOURS = 2 * 60 * 60_000
const settle = () => new Promise((r) => setTimeout(r, 0))

function setup(ask: () => Promise<ComputerAhead | null> = () => Promise.resolve('up')) {
  const s = { now: 1_000_000 }
  const asked = vi.fn(ask)
  return { s, asked, p: preparer({ now: () => s.now, ask: asked }) }
}

describe('preparer', () => {
  it('asks at the first keystroke and again only while the person keeps typing', () => {
    const t = setup()
    t.p.ask()
    t.p.ask()
    t.s.now += PREPARE_EVERY_MS - 1
    t.p.ask()
    expect(t.asked).toHaveBeenCalledTimes(1)
    t.s.now += 1
    t.p.ask()
    expect(t.asked).toHaveBeenCalledTimes(2)
  })

  it('says how far ahead of the start it asked, and how long that took', async () => {
    let done!: (c: ComputerAhead) => void
    const t = setup(() => new Promise((r) => (done = r)))
    t.p.ask()
    t.s.now += 80
    done('up')
    await settle()
    t.s.now += 4000
    expect(t.p.started()).toEqual({ prepareLeadMs: 4080, prepareMs: 80, prepareWoke: false })
  })

  it('remembers that the typing woke the computer when a later request finds it up, for one thread', async () => {
    const answers: ComputerAhead[] = ['waking', 'up']
    const t = setup(() => Promise.resolve(answers.shift()!))
    t.p.ask()
    await settle()
    t.s.now += PREPARE_EVERY_MS
    t.p.ask()
    await settle()
    expect(t.p.started()).toEqual({ prepareLeadMs: 0, prepareMs: 0, prepareWoke: true })
    expect(t.p.started().prepareWoke).toBeUndefined()
  })

  it('says nothing it does not know: a refused or failed request, or one from hours ago', async () => {
    for (const ask of [() => Promise.resolve(null), () => Promise.reject(new Error('offline'))]) {
      const t = setup(ask)
      t.p.ask()
      await settle()
      t.s.now += 10
      expect(t.p.started()).toEqual({ prepareLeadMs: 10 })
    }
    const t = setup(() => Promise.resolve('waking'))
    t.p.ask()
    await settle()
    t.s.now += HOURS
    expect(t.p.started()).toEqual({})
  })
})

describe('typingMeter', () => {
  it('times a message from its first character to its send, each on its own', () => {
    const s = { now: 5000 }
    const m = typingMeter({ now: () => s.now })
    m.changed('new', '', 'f')
    s.now += 4000
    m.changed('new', 'f', 'fix')
    expect(m.sent('new')).toBe(4000)
    expect(m.sent('new')).toBeUndefined()
    // Text deleted and begun again counts from the new beginning.
    m.changed('pal', '', 'a')
    s.now += 1000
    m.changed('pal', 'a', '')
    m.changed('pal', '', 'b')
    s.now += 20
    expect(m.sent('pal')).toBe(20)
    m.changed('new', '', 'left open')
    s.now += HOURS
    expect(m.sent('new')).toBeUndefined()
  })
})
