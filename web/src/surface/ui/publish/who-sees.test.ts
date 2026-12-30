import type { Bot } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import { isOwnBot, mayPublish, standingOf } from './who-sees'

const thread = (more: object = {}) => ({
  bot: true,
  done: false,
  session: { id: 'b', owner: { id: 'me' }, published: false },
  ...more,
})
const about = (more: Partial<Bot> = {}) =>
  ({
    id: 'b',
    state: 'private',
    endedAt: null,
    publishedAs: null,
    ...more,
  }) as Bot
const published = {
  bot: false,
  session: { id: 'b', owner: { id: 'me' }, published: true },
}

describe('who sees a bot’s Settings', () => {
  it('its owner, private or published', () => {
    expect(isOwnBot(thread(), 'me', null)).toBe(true)
    expect(isOwnBot(thread(published), 'me', null)).toBe(true)
  })

  it('nobody else, nor on another’s chat with it, nor on a thread', () => {
    expect(isOwnBot(thread(), 'dana', null)).toBe(false)
    expect(isOwnBot(thread(), 'me', 'dana')).toBe(false)
    expect(isOwnBot(thread({ bot: false }), 'me', null)).toBe(false)
    expect(isOwnBot(undefined, 'me', null)).toBe(false)
  })
})

describe('where a bot stands', () => {
  it('is open only when that is known', () => {
    expect(standingOf(thread(), undefined)).toBe('unknown')
    expect(standingOf(thread(), about())).toBe('open')
    expect(standingOf(thread(), about({ state: 'published' }))).toBe('open')
    expect(standingOf(thread(), about({ state: 'publishing' }))).toBe('half')
  })

  it('is closed by either of the two that say so', () => {
    const ended = '2026-12-01T00:00:00Z'
    expect(standingOf(thread({ done: true }), about())).toBe('closed')
    expect(standingOf(thread({ done: true }), undefined)).toBe('closed')
    expect(standingOf(thread(), about({ endedAt: ended }))).toBe('closed')
    expect(
      standingOf(thread(), about({ state: 'publishing', endedAt: ended })),
    ).toBe('closed')
  })
})

describe('who can publish it', () => {
  const may = (t = thread(), b?: Partial<Bot>, me = 'me', more = {}) =>
    mayPublish(t, me, { ...(b && { b: about(b) }), ...more })

  it('its owner, while it is private and open', () => {
    expect(may(thread(), {})).toBe(true)
    expect(may(thread(), {}, 'dana')).toBe(false)
    expect(may(thread())).toBe(false)
    expect(may(thread({ done: true }), {})).toBe(false)
    expect(may(thread(published), { state: 'published' })).toBe(false)
  })

  it('once, until what was published from it has ended', () => {
    const to = (endedAt: string | null) => ({
      p: about({ id: 'p', state: 'published', endedAt }),
    })
    expect(may(thread(), { publishedAs: 'p' }, 'me', to(null))).toBe(false)
    expect(may(thread(), { publishedAs: 'p' }, 'me', to('2026-12-01'))).toBe(
      true,
    )
  })
})
