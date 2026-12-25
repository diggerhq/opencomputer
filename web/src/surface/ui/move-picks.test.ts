import { describe, expect, it } from 'vitest'
import type { ThreadView } from '../store/views'
import { MOVE_SHORT, movePicks } from './move-picks'

const t = (id: string, title: string, at: number) =>
  ({ id, title, session: { lastActiveAt: new Date(at * 1000).toISOString() } }) as unknown as ThreadView

describe('Move under', () => {
  const all = Array.from({ length: 12 }, (_, i) => t(`cs_${i}`, `Thread ${i}`, i))

  it('shows a short menu of the threads most lately at work', () => {
    const { shown, more } = movePicks(all, '')
    expect(shown.map((x) => x.id)).toEqual(['cs_11', 'cs_10', 'cs_9', 'cs_8', 'cs_7'])
    expect(more).toBe(12 - MOVE_SHORT)
  })

  it('reaches every target by typing', () => {
    for (const x of all) expect(movePicks(all, x.title.toUpperCase()).shown).toContain(x)
    expect(movePicks(all, 'thread').shown).toHaveLength(12)
    expect(movePicks(all, 'nothing').shown).toEqual([])
  })

  it('says nothing more when they all fit', () => {
    expect(movePicks(all.slice(0, 3), '')).toMatchObject({ more: 0 })
  })
})
