import { describe, expect, it, vi } from 'vitest'
import { PREPARE_EVERY_MS, preparing } from './prepare'

function setup(ask: () => Promise<{ ok: boolean }> = () => Promise.resolve({ ok: true })) {
  const s = { now: 1_000_000 }
  const asked = vi.fn(ask)
  return { s, asked, p: preparing({ now: () => s.now, ask: asked }) }
}
const settle = () => new Promise((r) => setTimeout(r, 0))

describe('preparing', () => {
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

  it('says how long the message was typed, how far ahead of the send it asked, and how long that took', async () => {
    let done!: (r: { ok: boolean }) => void
    const t = setup(() => new Promise((r) => (done = r)))
    t.p.typed('new', '', 'f')
    t.p.ask()
    t.s.now += 80
    done({ ok: true })
    await settle()
    t.p.typed('new', 'f', 'fix')
    t.s.now += 4000
    // The composer clears itself, then sends.
    t.p.typed('new', 'fix', '')
    t.s.now += 2
    expect(t.p.before(['new', 'pal'], true)).toEqual({ typingMs: 4082, prepareLeadMs: 4082, prepareMs: 80 })
    // The next message is timed from its own first character.
    expect(t.p.before(['new', 'pal'], false)).toEqual({})
  })

  it('says nothing it does not know: a refused or failed ask, text deleted long before, a draft left for hours', async () => {
    for (const ask of [() => Promise.resolve({ ok: false }), () => Promise.reject(new Error('offline'))]) {
      const t = setup(ask)
      t.p.ask()
      await settle()
      t.s.now += 10
      expect(t.p.before(['new'], true)).toEqual({ prepareLeadMs: 10 })
    }
    const t = setup()
    t.p.typed('new', '', 'a')
    t.p.typed('new', 'a', '')
    t.s.now += 5000
    expect(t.p.before(['new'], true)).toEqual({})
    t.p.typed('new', '', 'b')
    t.s.now += 2 * 60 * 60_000
    t.p.typed('new', 'b', '')
    expect(t.p.before(['new'], true)).toEqual({})
  })
})
