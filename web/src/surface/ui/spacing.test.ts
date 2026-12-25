import { describe, expect, it } from 'vitest'
import { gapAbove, type RowKind } from './spacing'

const KINDS: RowKind[] = ['user', 'agent', 'work', 'ask', 'file', 'subagents', 'sent', 'line', 'day']

describe('the space above a row', () => {
  it('a work line sits nearer its answer than the messages before it', () => {
    expect(gapAbove('work', 'agent')).toBeLessThan(gapAbove('agent', 'work'))
  })

  it('messages of one turn are a paragraph apart, as inside a message', () => {
    expect(gapAbove('agent', 'agent')).toBe(12)
  })

  it('nothing inside a turn is as far apart as two turns', () => {
    const inTurn = KINDS.filter((k) => !['user', 'sent', 'day'].includes(k))
    for (const prev of KINDS)
      for (const row of inTurn)
        expect(gapAbove(prev, row)).toBeLessThan(gapAbove('agent', 'user'))
  })

  it('how a turn ended sits under its work line as an answer does', () => {
    expect(gapAbove('work', 'line')).toBe(gapAbove('work', 'agent'))
  })

  it('a first message of the person keeps its space when earlier rows land above it', () => {
    for (const prev of ['agent', 'work', 'line'] as const)
      expect(gapAbove(undefined, 'user')).toBe(gapAbove(prev, 'user'))
  })

  it('leaves room under a message for the icons that show there (MsgActs, 12px)', () => {
    for (const prev of ['agent', 'user'] as const)
      for (const row of KINDS)
        expect(gapAbove(prev, row)).toBeGreaterThanOrEqual(12)
  })
})
