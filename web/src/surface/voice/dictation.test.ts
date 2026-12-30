import { describe, expect, it } from 'vitest'
import { heardPart } from './dictation'

describe('heardPart', () => {
  it('starts an empty box with the words', () => expect(heardPart('', 'hello there')).toBe('hello there'))
  it('puts a space after what is written', () => expect(heardPart('Fix it', 'and ship')).toBe(' and ship'))
  it('adds none after a space or a new line', () => {
    expect(heardPart('Fix it ', 'now')).toBe('now')
    expect(heardPart('Fix it\n', 'now')).toBe('now')
  })
  it('adds nothing before anything is heard', () => expect(heardPart('Fix it', '')).toBe(''))
})
