import { Cron } from 'croner'
import type { ScheduleRow, ScheduleRun, ScheduleWhen } from '@opencomputer/sdk/computer'

// A schedule's trigger in words, and words back to a trigger (design 027 3.2, 4.2). The words are made
// here and stored nowhere. What is read back is what is written here, the short ways to type the same,
// and a plain five-field cron; anything else is null, and the page says it cannot be read.

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

const two = (n: number) => String(n).padStart(2, '0')
const clock = (h: number, m: number) => `${h}:${two(m)}`
const dayOf = (d: Date) => `${DAYS[d.getDay()].slice(0, 3)} ${d.getDate()} ${MONTHS[d.getMonth()]}`
const ordinal = (n: number) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`

// ------------------------------------------------------------------ to words

const whole = (s: string, max: number) => (/^\d+$/.test(s) && Number(s) <= max ? Number(s) : null)

function daysInWords(dow: string): string | null {
  if (dow === '*') return 'Every day'
  if (dow === '1-5') return 'Weekdays'
  const days = dow.split(',').map((d) => whole(d, 7))
  if (days.some((d) => d === null)) return null
  const set = [...new Set(days.map((d) => d! % 7))].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
  if (set.length === 7) return 'Every day'
  if (set.join() === '6,0') return 'Weekends'
  const names = set.map((d) => `${DAYS[d]}s`)
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

function cronInWords(cron: string): string {
  const [min, hour, dom, month, dow, ...more] = cron.trim().split(/\s+/)
  if (dow === undefined || more.length || month !== '*') return cron
  const everyDay = dom === '*' && dow === '*'
  const m = whole(min, 59)
  const h = whole(hour, 23)
  if (everyDay && hour === '*') {
    const step = /^\*\/(\d+)$/.exec(min)
    if (step && 60 % Number(step[1]) === 0) return `Every ${step[1]} minutes`
    if (m !== null) return m ? `Every hour at :${two(m)}` : 'Every hour'
  }
  const hours = /^\*\/(\d+)$/.exec(hour)
  if (everyDay && m === 0 && hours && 24 % Number(hours[1]) === 0) return `Every ${hours[1]} hours`
  if (m === null || h === null) return cron
  const date = whole(dom, 31)
  if (date !== null && dow === '*') return `The ${ordinal(date)} of every month at ${clock(h, m)}`
  const days = dom === '*' ? daysInWords(dow) : null
  return days ? `${days} at ${clock(h, m)}` : cron
}

/** "Weekdays at 9:00". The zone is said when it is not the reader's. `pull`: the pull request an event waits on, "PR #412". */
export function whenInWords(when: ScheduleWhen, pull: string | null = null, zone = localZone(), now = Date.now()): string {
  if (when.type === 'at') {
    const d = new Date(when.at)
    const year = d.getFullYear() === new Date(now).getFullYear() ? '' : ` ${d.getFullYear()}`
    return `Once, ${dayOf(d)}${year} at ${clock(d.getHours(), d.getMinutes())}`
  }
  if (when.type === 'cron') return cronInWords(when.cron) + (when.timezone === zone ? '' : ` (${when.timezone})`)
  if (when.event === 'pull_request.merged' || when.event === 'pull_request.closed')
    return `When ${pull ?? 'its pull request'} ${when.event === 'pull_request.merged' ? 'merges' : 'closes'}`
  return 'When something happens'
}

/** A moment as a schedule shows it: "Tomorrow, 9:00", "Mon 14 Dec, 9:00". */
export function moment(at: string | number, now = Date.now()): string {
  const d = new Date(at)
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000)
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days === -1 ? 'Yesterday' : dayOf(d)
  const year = d.getFullYear() === new Date(now).getFullYear() || Math.abs(days) < 180 ? '' : ` ${d.getFullYear()}`
  return `${day}${year}, ${clock(d.getHours(), d.getMinutes())}`
}

// ------------------------------------------------------------------ from words

const TIME = String.raw`(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?`

function timeIn(h: string, m: string | undefined, half: string | undefined): [number, number] | null {
  let hour = Number(h)
  const min = Number(m ?? 0)
  if (half && (hour < 1 || hour > 12)) return null
  if (half) hour = (hour % 12) + (half === 'pm' ? 12 : 0)
  return hour > 23 || min > 59 ? null : [hour, min]
}

const dayNamed = (w: string) => DAYS.findIndex((d) => new RegExp(`^${d.slice(0, 3)}(${d.slice(3)})?s?$`, 'i').test(w))

// "weekdays", "every monday and thursday", "fridays": the cron's day of the week.
function daysFrom(s: string): string | null {
  const t = s.replace(/^(every|on|each)\s+/, '').trim()
  if (/^(day|daily|night|morning|evening)$/.test(t)) return '*'
  if (/^(weekdays?|workdays?)$/.test(t)) return '1-5'
  if (/^weekends?$/.test(t)) return '0,6'
  const days = t.split(/\s*,\s*(?:and\s+)?|\s+and\s+|\s+/).map(dayNamed)
  return days.length && days.every((d) => d >= 0) ? [...new Set(days)].sort().join() : null
}

function onceFrom(s: string, now: number): ScheduleWhen | null {
  const m = new RegExp(`^(?:once,?\\s+)?(?:(today|tomorrow)|(?:([a-z]{3,9})\\s+)?(\\d{1,2})\\s+([a-z]{3})[a-z]*(?:\\s+(\\d{4}))?),?\\s+(?:at\\s+)?${TIME}$`).exec(s)
  if (!m) return null
  const time = timeIn(m[6], m[7], m[8])
  if (!time) return null
  const d = new Date(now)
  d.setHours(time[0], time[1], 0, 0)
  if (m[1]) d.setDate(d.getDate() + (m[1] === 'tomorrow' ? 1 : 0))
  else {
    const month = MONTHS.findIndex((x) => x.toLowerCase() === m[4])
    const year = m[5] ? Number(m[5]) : d.getFullYear()
    if (month < 0) return null
    d.setFullYear(year, month, Number(m[3]))
    // The 31st of a month without one.
    if (d.getMonth() !== month) return null
    if (!m[5] && d.getTime() <= now) d.setFullYear(year + 1)
    // A word before the date is its day, and the right one.
    if (m[2] && dayNamed(m[2]) !== d.getDay()) return null
  }
  return d.getTime() > now ? { type: 'at', at: d.toISOString() } : null
}

function cronFrom(s: string): string | null {
  if (/^(every hour|hourly)$/.test(s)) return '0 * * * *'
  const past = /^every hour at :(\d{2})$/.exec(s)
  if (past) return Number(past[1]) < 60 ? `${Number(past[1])} * * * *` : null
  const every = /^every (\d+) ?(minutes|mins?|hours)$/.exec(s)
  if (every) {
    const n = Number(every[1])
    const of = every[2] === 'hours' ? 24 : 60
    // One that does not divide the hour or the day is uneven at its end.
    if (n < 1 || n >= of || of % n) return null
    return of === 24 ? (n === 1 ? '0 * * * *' : `0 */${n} * * *`) : `*/${n} * * * *`
  }
  const at = new RegExp(`^(.+?),?\\s+(?:at\\s+)?${TIME}$`).exec(s)
  const time = at && timeIn(at[2], at[3], at[4])
  if (!time) return null
  const date = /^(?:on )?the (\d{1,2})(?:st|nd|rd|th) of (?:every|each|the) month$/.exec(at[1])
  if (date) return Number(date[1]) >= 1 && Number(date[1]) <= 31 ? `${time[1]} ${time[0]} ${Number(date[1])} * *` : null
  // "Every evening at 8" is 20:00 to most and 8:00 as written: only one that says which is read.
  if (/\b(night|evening)$/.test(at[1]) && !at[4] && time[0] < 12) return null
  const days = daysFrom(at[1])
  return days && `${time[1]} ${time[0]} * * ${days}`
}

/** The trigger these words name, in the reader's zone unless they end in another, or null when they cannot be read. */
export function whenFromWords(text: string, zone = localZone(), now = Date.now()): ScheduleWhen | null {
  const said = /^(.*?)\s*\(([A-Za-z0-9_+\-/]+)\)$/.exec(text.trim())
  const timezone = said?.[2] ?? zone
  const words = (said?.[1] ?? text).trim().replace(/\s+/g, ' ')
  if (!said) {
    const once = onceFrom(words.toLowerCase(), now)
    if (once) return once
  }
  const cron = words.split(' ').length === 5 && /^[\d*]/.test(words) ? words : cronFrom(words.toLowerCase())
  if (!cron) return null
  const when: ScheduleWhen = { type: 'cron', cron, timezone }
  return nextTimes(when, 1, now).length ? when : null
}

/** The next times a trigger runs, at most `n`; none when it is not one that can run. */
export function nextTimes(when: ScheduleWhen, n: number, now = Date.now()): number[] {
  if (when.type === 'at') return Date.parse(when.at) > now ? [Date.parse(when.at)] : []
  if (when.type !== 'cron') return []
  try {
    return new Cron(when.cron, { timezone: when.timezone, paused: true }).nextRuns(n, new Date(now)).map((d) => d.getTime())
  } catch {
    return []
  }
}

// The server's own limit (SCHEDULE_GAP_MIN_MS).
export const tooOften = (when: ScheduleWhen): boolean => nextTimes(when, 6).some((t, i, all) => i > 0 && t - all[i - 1] < 15 * 60_000)

// ------------------------------------------------------------------ where it stands

/** Whether nothing is left for it to do, so that it ends when it is resumed. `pull`: the state of the pull request an event waits on. */
export function over(s: Pick<ScheduleRow, 'when' | 'endsAt'>, pull: string | null | undefined, now = Date.now()): boolean {
  const ends = s.endsAt ? Date.parse(s.endsAt) : Infinity
  if (s.when.type === 'event') return ends <= now || pull === undefined || pull === 'merged' || (pull === 'closed' && s.when.event === 'pull_request.closed')
  return !(nextTimes(s.when, 1, now)[0] < ends)
}

/** Paused by the platform, or its last run failed: what Scheduled puts first, with the alert dot. */
export const broken = (s: ScheduleRow): boolean =>
  s.status === 'paused' ? s.statusReason !== null && s.statusReason !== 'done' : s.lastRun?.status === 'failed'

/** When it runs next, or why it does not. */
export function nextInWords(s: ScheduleRow, me: string, now = Date.now()): string {
  if (s.status === 'ended') return 'Ended'
  if (s.status === 'paused') {
    if (s.statusReason === 'failures') return 'Paused after 3 failures'
    if (s.statusReason === 'unattended') return 'Paused until you look at it'
    if (s.statusReason === 'owner_gone') return 'Paused: its owner left'
    if (s.statusBy?.via === 'agent') return 'Paused by the agent'
    return s.statusBy?.id === me ? 'Paused by you' : s.statusBy?.name ? `Paused by ${s.statusBy.name}` : 'Paused'
  }
  if (s.when.type === 'event') return s.when.event === 'pull_request.merged' ? 'Waiting for the merge' : 'Waiting for it to close'
  return s.nextAt ? moment(s.nextAt, now) : 'Not scheduled'
}

/** Why a run failed, was skipped or was missed, as the end of a line: "Failed: out of credits". */
const FAILED: Record<string, string> = {
  insufficient_credits: 'out of credits',
  model_refused: 'the model was refused',
  computer_unavailable: 'the computer was not reachable',
  turn_failed: 'the agent stopped with an error',
  abandoned: 'it never ended',
  agent_turns: 'nobody has looked at the thread for a while',
  too_deep: 'the thread is too far under others',
  session_done: 'the thread was done',
  session_not_found: 'the thread was gone',
  forbidden: 'its owner may not start it',
  undelivered: 'it could not be delivered',
  cancelled: 'it was stopped',
  deleted: 'its thread was deleted',
}

/** What came of a run, in words. `said`: what it reported, when that is known. */
export function runInWords(run: Pick<ScheduleRun, 'status' | 'error'>, said: string | null = null): string {
  switch (run.status) {
    case 'pending':
      return 'Starting'
    case 'running':
      return 'Running'
    case 'quiet':
      return 'Quiet'
    case 'reported':
      return said ?? 'Reported'
    case 'failed':
      return `Failed: ${FAILED[run.error?.code ?? ''] ?? 'something went wrong'}`
    case 'skipped':
      return 'Skipped: the one before was still running'
    case 'missed':
      return 'Missed: it could not start on time'
  }
}

/** The days from one moment to a later one: "3 – 8 Dec", "25 Nov – 1 Dec". */
export function daysInRange(from: string, to: string): string {
  const a = new Date(from)
  const b = new Date(to)
  const month = (d: Date) => MONTHS[d.getMonth()]
  if (a.toDateString() === b.toDateString()) return `${b.getDate()} ${month(b)}`
  return a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear() ? `${a.getDate()} – ${b.getDate()} ${month(b)}` : `${a.getDate()} ${month(a)} – ${b.getDate()} ${month(b)}`
}

/** When a run was for, or was asked for. */
export const runAt = (run: Pick<ScheduleRun, 'scheduledAt' | 'createdAt'>): string => run.scheduledAt ?? run.createdAt

/** Runs newest first, the quiet ones next to each other as one. */
export function foldQuiet(runs: readonly ScheduleRun[]): (ScheduleRun | ScheduleRun[])[] {
  const out: (ScheduleRun | ScheduleRun[])[] = []
  for (const run of runs) {
    const last = out[out.length - 1]
    if (run.status !== 'quiet') out.push(run)
    else if (Array.isArray(last)) last.push(run)
    else out.push([run])
  }
  return out
}
