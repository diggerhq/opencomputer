import type { AppUpdate } from '../host'

const DAY = 86_400_000

// The most telling true thing the shell knows of an update: how many releases
// were missed, else how long the new one has been out, else which it is.
export function missing(u: AppUpdate, now: number): string {
  if (u.behind && u.behind > 1) return `You’re ${u.behind} versions behind`
  const days = u.since ? Math.floor((now - Date.parse(u.since)) / DAY) : 0
  if (days >= 1)
    return `Version ${u.version} has been out ${days === 1 ? 'a day' : `${days} days`}`
  return `Version ${u.version} is out`
}
