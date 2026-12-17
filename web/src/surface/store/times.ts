import type { Instant } from '@opencomputer/sdk/computer'

// Times as the rows of areas and work show them. A row's times are instants;
// a view compares milliseconds. The words are in the reader's own time zone,
// on a 24-hour clock, as the design writes them ("12:00", "Thursday 18:10").

export const ms = (i: Instant | number | null | undefined): number | null => {
  if (i === null || i === undefined) return null
  if (typeof i === 'number') return i
  const t = Date.parse(i)
  return Number.isNaN(t) ? null : t
}

const two = (n: number) => String(n).padStart(2, '0')
const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// "12:00"
export const clock = (t: number): string => {
  const d = new Date(t)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}

// Whole days from `t`'s day to `now`'s: 0 today, 1 yesterday, -1 tomorrow.
export const daysAgo = (t: number, now: number): number =>
  Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 86_400_000)

// A row's right edge: the time today, the weekday within a week, else the date.
export function short(t: number, now: number): string {
  const days = daysAgo(t, now)
  const d = new Date(t)
  if (days === 0) return clock(t)
  if (days === -1) return `tomorrow ${clock(t)}`
  if (Math.abs(days) < 7) return SHORT[d.getDay()]
  return `${d.getDate()} ${MONTH[d.getMonth()]}`
}

// The since line: "10:02", "yesterday 18:10", "Thursday 18:10", "3 Dec".
export function long(t: number, now: number): string {
  const days = daysAgo(t, now)
  const d = new Date(t)
  if (days === 0) return clock(t)
  if (days === 1) return `yesterday ${clock(t)}`
  if (days > 1 && days < 7) return `${LONG[d.getDay()]} ${clock(t)}`
  return `${d.getDate()} ${MONTH[d.getMonth()]}`
}

// A clock that counts: "0:08", "12:40".
export const elapsed = (from: number, now: number): string => {
  const s = Math.max(0, Math.floor((now - from) / 1000))
  return `${Math.floor(s / 60)}:${two(s % 60)}`
}

// What is left before a time, in its last hour: "in 38 min", "in under a minute".
export function left(t: number, now: number): string | null {
  const d = t - now
  if (d <= 0 || d > 3_600_000) return null
  const m = Math.floor(d / 60_000)
  return m < 1 ? 'in under a minute' : `in ${m} min`
}
