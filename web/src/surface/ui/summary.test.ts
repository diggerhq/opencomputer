import { describe, expect, it } from 'vitest'
import { linked } from './summary'

describe('linked', () => {
  it('knows a thread, a result and an address, and opens nothing else', () => {
    expect(linked('cs_a1')).toEqual({ thread: 'cs_a1' })
    expect(linked('https://app.example/computer/work/t/cs_a1')).toEqual({ thread: 'cs_a1' })
    expect(linked('res_b2')).toEqual({ result: 'res_b2' })
    expect(linked('https://github.com/o/r/pull/4')).toEqual({ url: 'https://github.com/o/r/pull/4' })
    expect(linked('javascript:alert(1)')).toBeNull()
  })
})
