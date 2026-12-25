import { describe, expect, it } from 'vitest'
import { isInspect, readRoute, writeRoute } from './route'

const base = '/computer/work'

describe('the inspect route', () => {
  it('reads a thread, a tab and a line', () => {
    expect(isInspect(base, '/computer/work/inspect')).toBe(true)
    expect(isInspect(base, '/computer/work/inspector')).toBe(false)
    expect(
      readRoute(base, '/computer/work/inspect/cs_1', '?tab=setup&seq=12'),
    ).toEqual({ thread: 'cs_1', tab: 'setup', seq: 12, call: null })
    expect(
      readRoute(base, '/computer/work/inspect', '?tab=nope&seq=-1'),
    ).toEqual({ thread: null, tab: 'transcript', seq: null, call: null })
  })

  it('writes what it reads, keeping the demo switch', () => {
    const r = {
      thread: 'cs_1',
      tab: 'computer' as const,
      seq: null,
      call: 'c4',
    }
    const url = writeRoute(base, r, '?fake&x=1')
    expect(url).toBe('/computer/work/inspect/cs_1?fake=&tab=computer&call=c4')
    const [path, search] = url.split('?')
    expect(readRoute(base, path, `?${search}`)).toEqual(r)
  })
})
