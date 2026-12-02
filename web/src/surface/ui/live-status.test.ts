import { describe, expect, it } from 'vitest'
import { liveOf } from './live-line'
import type { Item } from '../store/transcript'

const user = (state?: 'sending' | 'failed'): Item => ({
  kind: 'user',
  key: 'u',
  text: 'hello',
  author: null,
  at: '2026-12-02T00:00:00.000Z',
  state,
})

describe('liveOf', () => {
  it('says Starting while a new thread has not reached the model', () => {
    expect(
      liveOf([user('sending')], true, 'starting', '2026-12-02T00:00:00.000Z'),
    ).toEqual({
      label: 'Starting…',
      since: '2026-12-02T00:00:00.000Z',
    })
  })

  it('hands off to Thinking once the turn has work, and hides the line after a refusal', () => {
    const work: Item = {
      kind: 'work',
      key: 'w',
      entries: [{ kind: 'thinking', key: 't', text: '', ms: null }],
      settled: false,
      ms: null,
      at: '2026-12-02T00:00:02.000Z',
    }
    expect(
      liveOf([user(), work], true, 'starting', '2026-12-02T00:00:00.000Z')
        ?.label,
    ).toBe('Thinking')
    expect(liveOf([user('failed')], true, 'starting')).toBeNull()
  })
})
