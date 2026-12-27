// @vitest-environment node
// Design 027 3.2, 4.2: the words a trigger is shown in are read back as the same trigger.

import { describe, expect, it } from 'vitest'
import type { ScheduleWhen } from '@opencomputer/sdk/computer'
import { END_EXAMPLES, endFromWords, endInWords, nextTimes, WHEN_EXAMPLES, whenFromWords, whenInWords } from './schedule-words'

const ZONE = 'Europe/London'
// A Tuesday, in the zone the tests run in.
const NOW = new Date(2026, 11, 8, 12, 0).getTime()
const cron = (cron: string, timezone = ZONE): ScheduleWhen => ({ type: 'cron', cron, timezone })
const read = (s: string) => whenFromWords(s, ZONE, NOW)

describe('a trigger in words', () => {
  it.each([
    ['0 9 * * 1-5', 'Weekdays at 9:00'],
    ['0 2 * * *', 'Every day at 2:00'],
    ['0 16 * * 5', 'Fridays at 16:00'],
    ['30 8 * * 1,4', 'Mondays and Thursdays at 8:30'],
    ['0 10 * * 0,6', 'Weekends at 10:00'],
    ['0 9 1 * *', 'The 1st of every month at 9:00'],
    ['0 9 12 * *', 'The 12th of every month at 9:00'],
    ['0 * * * *', 'Every hour'],
    ['15 * * * *', 'Every hour at :15'],
    ['*/30 * * * *', 'Every 30 minutes'],
    ['0 */2 * * *', 'Every 2 hours'],
    ['0 9 1 1 *', '0 9 1 1 *'],
    ['0 9 1 * 1', '0 9 1 * 1'],
    ['0 9-17 * * 1-5', '0 9-17 * * 1-5'],
  ])('%s is "%s", and back', (expr, words) => {
    expect(whenInWords(cron(expr), null, ZONE, NOW)).toBe(words)
    expect(read(words)).toEqual(cron(expr))
  })

  it('names a zone that is not the reader’s', () => {
    const when = cron('0 9 * * 1-5', 'America/New_York')
    expect(whenInWords(when, null, ZONE, NOW)).toBe('Weekdays at 9:00 (America/New_York)')
    expect(read('Weekdays at 9:00 (America/New_York)')).toEqual(when)
  })

  it('says one moment, and reads it back', () => {
    const at = (y: number, m: number, d: number) => ({ type: 'at', at: new Date(y, m, d, 9, 0).toISOString() }) as const
    expect(whenInWords(at(2026, 11, 14), null, ZONE, NOW)).toBe('Once, Mon 14 Dec at 9:00')
    expect(read('Once, Mon 14 Dec at 9:00')).toEqual(at(2026, 11, 14))
    expect(whenInWords(at(2027, 0, 4), null, ZONE, NOW)).toBe('Once, Mon 4 Jan 2027 at 9:00')
    expect(read('Once, Mon 4 Jan 2027 at 9:00')).toEqual(at(2027, 0, 4))
    expect(read('4 jan 9am')).toEqual(at(2027, 0, 4))
    expect(read('January 4th at 9')).toEqual(at(2027, 0, 4))
    expect(read('tomorrow at 9')).toEqual(at(2026, 11, 9))
  })
})

describe('words read as a trigger', () => {
  it.each([
    ['weekdays at 9', '0 9 * * 1-5'],
    ['every weekday at 9am', '0 9 * * 1-5'],
    ['every monday, wednesday and friday at 5:30 pm', '30 17 * * 1,3,5'],
    ['daily at 12am', '0 0 * * *'],
    ['tue 18:00', '0 18 * * 2'],
    ['every evening at 8pm', '0 20 * * *'],
    ['every night at 21:30', '30 21 * * *'],
  ])('"%s" is %s', (words, expr) => expect(read(words)).toEqual(cron(expr)))

  it.each(['', 'soon', 'every evening at 8', 'every night at 9', 'until 14 dec at 9', 'every 14 dec at 9', 'tue 14 dec at 9', 'weekdays', 'weekdays at 25', 'every 7 minutes', 'today at 9', 'once, 31 nov at 9:00', 'someday at 9', 'mondays at 13pm', '99 9 * * *', 'weekdays at 9 (Nowhere/Land)', '0 0 9 * * 1'])(
    'does not guess at "%s"',
    (words) => expect(read(words)).toBeNull(),
  )
})

describe('the day it ends', () => {
  const end = (y: number, m: number, d: number) => new Date(y, m, d, 23, 59, 59).toISOString()
  it.each([
    ['31 dec', end(2026, 11, 31)],
    ['jan 31', end(2027, 0, 31)],
    ['Sun 31 Jan 2027', end(2027, 0, 31)],
    ['today', end(2026, 11, 8)],
    ['in 2 weeks', end(2026, 11, 22)],
    ['never', null],
    ['', undefined],
    ['31 nov', undefined],
    ['mon 31 jan 2027', undefined],
    ['1 dec 2026', undefined],
  ])('"%s"', (words, at) => expect(endFromWords(words, NOW)).toBe(at))

  it('is said as it is read', () => {
    expect(endInWords(end(2027, 0, 31), NOW)).toBe('Sun 31 Jan 2027')
    expect(endInWords(end(2026, 11, 31), NOW)).toBe('Thu 31 Dec')
  })
})

it('reads every example it gives', () => {
  for (const x of WHEN_EXAMPLES) expect(read(x), x).not.toBeNull()
  for (const x of END_EXAMPLES) expect(endFromWords(x, NOW), x).not.toBeUndefined()
})

it('knows the next times of a trigger', () => {
  const friday = nextTimes(cron('0 9 * * 1-5'), 3, Date.UTC(2026, 11, 11, 8))
  expect(friday.map((t) => new Date(t).toISOString())).toEqual(['2026-12-11T09:00:00.000Z', '2026-12-14T09:00:00.000Z', '2026-12-15T09:00:00.000Z'])
})
