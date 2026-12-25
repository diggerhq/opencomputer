import { describe, expect, it } from 'vitest'
import {
  advance,
  CATCH_UP_MS,
  FRESH_MS,
  isFresh,
  LONGEST_WORD,
  MIN_CPS,
  startAt,
  wholeWords,
} from './reveal'

describe('advance', () => {
  it('reveals a small backlog at the minimum pace', () => {
    const text = 'x'.repeat(100)
    expect(advance(text, 90, 100)).toBe(90 + Math.ceil((MIN_CPS * 100) / 1000))
  })

  it('drains a burst within the catch-up time, steadily', () => {
    const text = 'x'.repeat(4000)
    let shown = 0
    let frames = 0
    while (shown < text.length && frames < 1000) {
      const next = advance(text, shown, 16)
      expect(next).toBeGreaterThan(shown)
      shown = next
      frames++
    }
    expect(shown).toBe(text.length)
    // Proportional to the backlog: it closes most of the gap within CATCH_UP_MS, then trickles.
    let half = 0
    for (let t = 0; t < CATCH_UP_MS; t += 16) half = advance(text, half, 16)
    expect(half).toBeGreaterThan(text.length * 0.6)
  })

  it('always moves, and never past the end', () => {
    expect(advance('abc', 0, 0)).toBe(1)
    expect(advance('abc', 2, 10_000)).toBe(3)
    expect(advance('abc', 3, 16)).toBe(3)
  })

  it('never splits an emoji', () => {
    const text = 'a😀b'
    // 'a' then the two halves of the emoji: one frame from 1 must take both.
    expect(advance(text, 0, 0)).toBe(1)
    expect(advance(text, 1, 0)).toBe(3)
  })
})

describe('wholeWords', () => {
  it('holds a word back until it is whole', () => {
    expect(wholeWords('Reading the file', 3)).toBe(0)
    expect(wholeWords('Reading the file', 8)).toBe(8)
    expect(wholeWords('Reading the file', 10)).toBe(8)
    expect(wholeWords('Reading the file', 16)).toBe(12)
  })
  it('never goes back as the pace moves on', () => {
    const text = `One two https://example.com/${'x'.repeat(80)} three four`
    let last = 0
    for (let i = 0; i <= text.length; i++) {
      const now = wholeWords(text, i)
      expect(now).toBeGreaterThanOrEqual(last)
      last = now
    }
  })
  it('does not hold a long run without spaces', () => {
    expect(wholeWords('x'.repeat(100), LONGEST_WORD + 5)).toBe(LONGEST_WORD + 5)
  })
  it('lets Chinese and Japanese through a character at a time', () => {
    expect(wholeWords('你好世界', 3)).toBe(3)
  })
})

describe('startAt', () => {
  it('starts a short stream from the beginning', () => {
    expect(startAt('Looking', true)).toBe(0)
  })
  it('shows a long stream opened mid-way as it is', () => {
    const long = 'x'.repeat(1000)
    expect(startAt(long, true)).toBe(1000)
  })
  it('shows whole text at once', () => {
    expect(startAt('Done.', false)).toBe(5)
  })
})

describe('isFresh', () => {
  const now = Date.parse('2026-12-24T12:00:00Z')
  it('is fresh just after it was written', () => {
    expect(isFresh('2026-12-24T11:59:58Z', now)).toBe(true)
  })
  it('is history once older than FRESH_MS', () => {
    expect(isFresh(new Date(now - FRESH_MS - 1).toISOString(), now)).toBe(false)
  })
  it('is history when the time is unknown', () => {
    expect(isFresh('', now)).toBe(false)
  })
})
