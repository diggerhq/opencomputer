import { describe, expect, it } from 'vitest'
import { areaOfLocation, memoryLocation, parseLocation, parsePath, printLocation, type Location } from './location'

describe('the location of the view of areas and work', () => {
  const all: [string, Location][] = [
    ['/', { screen: 'home' }],
    ['/a/ar_1', { screen: 'area', area: 'ar_1' }],
    ['/a/ar_1/w/wk_2', { screen: 'area', area: 'ar_1', work: 'wk_2' }],
    ['/a/ar_1/settings', { screen: 'settings', area: 'ar_1' }],
    ['/a/ar_1/talk', { screen: 'focus', area: 'ar_1' }],
    ['/w/wk_2', { screen: 'focus', work: 'wk_2' }],
    ['/needs', { screen: 'needs' }],
    ['/needs?ask=ask_3', { screen: 'needs', ask: 'ask_3' }],
    ['/sessions', { screen: 'sessions', filter: {} }],
    ['/sessions/cs_4?area=ar_1', { screen: 'sessions', filter: { area: 'ar_1' }, session: 'cs_4' }],
    ['/sessions?work=wk_2', { screen: 'sessions', filter: { work: 'wk_2' } }],
    ['/w/wk_2?r=res_5', { screen: 'focus', work: 'wk_2', result: 'res_5' }],
  ]

  it('prints every location to the path that parses back to it', () => {
    for (const [path, loc] of all) {
      expect(printLocation(loc)).toBe(path)
      const [p, q] = path.split('?')
      expect(parseLocation(p, q)).toEqual(loc)
    }
  })

  it('opens an old thread link as its session, and an unknown path as home', () => {
    expect(parseLocation('/t/cs_9')).toEqual({ screen: 'sessions', filter: {}, session: 'cs_9' })
    expect(parseLocation('/nowhere/at/all')).toEqual({ screen: 'home' })
  })

  it('reads /new as home with the box in "new work here"', () => {
    expect(parsePath('/new')).toEqual({ loc: { screen: 'home' }, start: true })
  })

  it('names the area of the locations that have one', () => {
    expect(areaOfLocation({ screen: 'area', area: 'ar_1', work: 'wk_2' })).toBe('ar_1')
    expect(areaOfLocation({ screen: 'focus', area: 'ar_1' })).toBe('ar_1')
    expect(areaOfLocation({ screen: 'focus', work: 'wk_2' })).toBeNull()
    expect(areaOfLocation({ screen: 'needs' })).toBeNull()
  })

  it('replaces the entry or pushes one, and goes back', () => {
    const port = memoryLocation()
    port.set({ screen: 'area', area: 'ar_1' }, { replace: true })
    port.set({ screen: 'focus', work: 'wk_2' }, { replace: false })
    expect(port.stack).toHaveLength(2)
    const seen: Location[] = []
    port.onChange((l) => seen.push(l))
    port.back()
    expect(seen).toEqual([{ screen: 'area', area: 'ar_1' }])
  })
})
