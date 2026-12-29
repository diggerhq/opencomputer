import { describe, expect, it } from 'vitest'
import { subscriptionNotice, type Subscription } from './subscription'

const now = new Date('2026-12-28T22:00:00Z')
const s = (over: Partial<Subscription>): Subscription => ({ provider: 'claude', health: 'limited', limitedUntil: '2026-12-30T03:00:00Z', fallback: 'credits', ...over })

describe('subscriptionNotice', () => {
  it('says the plan is at its limit, what runs threads meanwhile and until when', () => {
    const n = subscriptionNotice(s({}), now)!
    expect(n.text).toMatch(/^Your Claude plan is at its limit\. Your threads run on OpenComputer credits until .*(29|30).*\.$/)
    expect(n.action).toBe('Change subscription')
    expect(subscriptionNotice(s({ fallback: 'none', limitedUntil: null }), now)!.text).toBe('Your Claude plan is at its limit. Your threads can’t run until it resets.')
  })

  it('says a rejected login has to be reconnected', () => {
    expect(subscriptionNotice(s({ provider: 'codex', health: 'invalid', limitedUntil: null, fallback: 'none' }), now)).toEqual({
      key: 'codex:invalid',
      text: 'Your ChatGPT login stopped working. Your threads can’t run until you reconnect it.',
      action: 'Reconnect',
    })
  })

  it('says nothing of a working or paused one, none at all, or a limit that is over', () => {
    for (const health of ['ok', 'unchecked', 'paused'] as const) expect(subscriptionNotice(s({ health }), now)).toBeNull()
    expect(subscriptionNotice(null, now)).toBeNull()
    expect(subscriptionNotice(s({ limitedUntil: '2026-12-28T21:59:00Z' }), now)).toBeNull()
  })

  it('is a new notice at the next limit', () => {
    expect(subscriptionNotice(s({}), now)!.key).not.toBe(subscriptionNotice(s({ limitedUntil: '2027-01-02T03:00:00Z' }), now)!.key)
  })
})
