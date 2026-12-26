import type { ApiEvent, Row, ScheduleRow, ScheduleRun, SessionRow } from '@opencomputer/sdk/computer'
import { nextTimes } from './store/schedule-words'

// Schedules for the demo host (`?fake=schedules`, design 027): a watch that has reported, one paused after
// three failures, one waiting for a merge, one for later today and one a person paused. Its times are
// taken from now, so what it shows is always the near past and the near future.

const ME = 'usr_igor'
const PRICING = 'cs_demo0pricing000'
const RUN = 'cs_demo0acmepro000'
const DEPS = 'cs_demo0depsnight0'
const DAY = 86_400_000
const me = { id: ME, name: 'Igor', via: 'app', client: null } as const
const agent = (sid: string) => ({ id: sid, name: null, via: 'agent', client: null }) as const
const system = { id: 'platform', name: null, via: 'platform', client: null } as const

const WATCH = `Read the pricing pages of Acme, Borealis and Cinder. Compare with what you saw last time, kept in the Doc. If a price, a plan or a limit changed, say what changed and link the page. If nothing did, end quietly.

Look at these, in this order:
- The monthly and the yearly price of each plan, in dollars.
- What each plan includes: seats, storage, build minutes and support.
- Limits in the small print, and anything marked as new, beta or going away.

When a page does not load, try it once more after a minute. If it still does not, say which one, and go on with the others. Do not guess a price from another page or from a search result.

Then update the table in the Doc: one row for each plan, the date it was last checked, and the old price beside the new one when it changed. Keep the rows of plans that are gone, marked as gone.

Tell me in two or three lines, the largest change first. Leave out wording and layout.`

export function demoSchedules(o: { like: SessionRow; pull: { sessionId: string; resultId: string }; version: number }) {
  const now = Date.now()
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const iso = (at: number) => new Date(at).toISOString()
  const base = { version: o.version }
  const runs = new Map<string, ScheduleRun[]>()

  const make = (id: string, sessionId: string, s: Pick<ScheduleRow, 'when' | 'input'> & Partial<ScheduleRow>): ScheduleRow => {
    const made = iso(now - 20 * DAY)
    const status = s.status ?? 'active'
    return {
      kind: 'schedule', ...base, id, sessionId, action: { type: 'session' }, overlap: 'skip', endsAt: null, status, statusBy: null, statusReason: null,
      nextAt: status === 'active' && s.when.type !== 'event' ? iso(nextTimes(s.when, 1)[0]) : null,
      lastRun: null, createdBy: agent(sessionId), createdAt: made, updatedAt: made, endedAt: null, ...s,
    }
  }
  const cron = (expression: string) => ({ type: 'cron', cron: expression, timezone: zone }) as const
  let made = 0
  const run = (s: ScheduleRow, at: number, status: ScheduleRun['status'], more: Partial<ScheduleRun> = {}): ScheduleRun => ({
    id: `run_demo${String(made++).padStart(12, '0')}`, scheduleId: s.id, sessionId: s.sessionId, status, error: null, started: null,
    scheduledAt: iso(at), manual: false, createdAt: iso(at), startedAt: iso(at), endedAt: status === 'running' ? null : iso(at + 50_000), ...more,
  })
  // The weekday nine o'clocks behind us, newest first.
  const nines: number[] = []
  for (let d = 0; nines.length < 9; d++) {
    const at = new Date(now - d * DAY)
    at.setHours(9, 0, 0, 0)
    if (at.getTime() < now - 60_000 && at.getDay() % 6) nines.push(at.getTime())
  }

  const watch = make('sch_demo0pricing000', PRICING, { when: cron('0 9 * * 1-5'), input: WATCH, createdBy: me })
  runs.set(watch.id, nines.map((at, i) => (i === 0 ? run(watch, at, 'reported', { started: { sessionId: RUN, turnId: 'tn_demo0acme1' } }) : i === 6 ? run(watch, at, 'failed', { error: { code: 'computer_unavailable', message: 'The computer was not reachable.' } }) : run(watch, at, 'quiet'))))
  const night = (d: number) => new Date(now - d * DAY).setHours(2, 0, 0, 0)
  const deps = make('sch_demo0depsnight', DEPS, {
    when: cron('0 2 * * *'), input: 'Update the dependencies that have a patch release, run the tests, and open a pull request.', status: 'paused', statusReason: 'failures', statusBy: system,
  })
  runs.set(deps.id, [1, 2, 3].map((d) => run(deps, night(d), 'failed', { error: { code: 'turn_failed', message: 'The agent stopped with an error.' } })))
  const digest = make('sch_demo0digest000', PRICING, { when: cron('0 17 * * 5'), input: 'Write a short digest of the week’s price changes.', action: { type: 'turn' }, status: 'paused', statusBy: me })
  const merge = make('sch_demo0merge0000', o.pull.sessionId, { when: { type: 'event', event: 'pull_request.merged', resultId: o.pull.resultId }, input: 'Check that staging still works, and tell me.' })
  const later = make('sch_demo0later0000', o.like.id, { when: { type: 'at', at: iso(Math.ceil((now + 3 * 3_600_000) / 1_800_000) * 1_800_000) }, input: 'Look at the error rate again.', action: { type: 'turn' } })
  const schedules = [watch, deps, digest, merge, later]
  for (const s of schedules) s.lastRun = runs.get(s.id)?.[0] ?? null

  const thread = (id: string, title: string, more: Partial<SessionRow>): SessionRow =>
    ({ ...o.like, ...base, id, title, agentTitle: title, lastTurn: null, blocked: false, status: 'idle', page: null, lastSeq: 6, lastAgentSeq: 4, createdAt: iso(now - 20 * DAY), lastActiveAt: iso(nines[0] + 50_000), position: now, ...more }) as SessionRow
  const rows: Row[] = [
    thread(PRICING, 'Competitor pricing', { thingSince: iso(now - 20 * DAY), page: { summary: 'Watching the pricing of Acme, Borealis and Cinder. Acme raised Pro from $39 to $49; the others have not moved.', at: iso(nines[0] + 60_000), replies: [], hiddenAt: null } }),
    thread(RUN, 'Acme raised Pro', { parentSession: PRICING, runOf: { scheduleId: watch.id, runId: watch.lastRun!.id }, createdAt: iso(nines[0]) }),
    thread(DEPS, 'Dependency updates', { blocked: true, position: now - 1 }),
    { kind: 'note', ...base, id: 'nt_demo0acme00', sessionId: RUN, what: 'Acme raised Pro from $39 to $49', resultId: null, atSeq: 4, atCall: 'call_acme_note', turnId: 'tn_demo0acme1', createdAt: iso(nines[0] + 45_000) } as unknown as Row,
    { kind: 'need', ...base, id: 'nd_demo0depsnight', sessionId: DEPS, state: 'open', turnId: null, atSeq: null, atCall: null, what: 'Paused after 3 failed runs in a row: "Update the dependencies that have a patch release…". The agent stopped with an error.', options: [{ label: 'Resume' }, { label: 'Stop it' }], recommend: null, holds: null, answer: null, answeredBy: null, answeredAt: null, createdAt: iso(night(1) + 60_000) } as unknown as Row,
    { kind: 'read', ...base, id: `${ME}:${PRICING}`, member: ME, sessionId: PRICING, readSeq: 6 },
    { kind: 'read', ...base, id: `${ME}:${DEPS}`, member: ME, sessionId: DEPS, readSeq: 6 },
    ...schedules,
  ]

  const log = (sid: string, turnId: string, at: number, first: Partial<ApiEvent>, input: string, steps: string[], answer: string, runId?: string) => {
    let seq = 0
    const ev = (type: string, data: unknown, after = 0, more: object = {}) => ({ id: `ev_${sid}_${++seq}`, seq, createdAt: iso(at + after), sessionId: sid, turnId, type, actor: null, data, ...more }) as unknown as ApiEvent
    const by = runId ? { trigger: 'schedule', runId } : { trigger: 'message' }
    const events = [
      ev('message.received', { input, ...(runId && { runId }) }, 0, first),
      ev('turn.started', { turn: { trigger: by.trigger }, ...by }),
      ...steps.flatMap((title, i) => ['tool.started', 'tool.completed'].map((type) => ev(type, { callId: `call_${sid}_${i}`, toolName: 'Bash', title }, 5_000 * (i + 1)))),
      ev('message.completed', { text: answer, blockId: `bl_${sid}` }, 45_000),
      ev('turn.completed', {}, 50_000),
    ]
    return { events, lastSeq: seq, hasMore: false, syncedAt: iso(now), cursor: `e1.0.${seq}`, earlierTurns: [] }
  }
  const pages = ['Read acme.dev/pricing', 'Read borealis.io/pricing', 'Read cinder.com/plans']
  const events: Record<string, unknown> = {
    [`/sessions/${PRICING}/events`]: log(PRICING, 'tn_demo0price1', now - 20 * DAY, { actor: me }, 'Keep an eye on the pricing of Acme, Borealis and Cinder. Check every weekday at 9, only tell me if something changed.', [...pages, 'Write the Doc'],
      'I read the three pages and wrote today’s prices in the Doc.\n\nI’ll look again every weekday at 9:00 and only tell you if a price, a plan or a limit changed. Say so when you want it to stop.'),
    [`/sessions/${RUN}/events`]: log(RUN, 'tn_demo0acme1', nines[0], { actor: system }, WATCH, ['Read the Doc', ...pages, 'Write the Doc'],
      'Acme changed one price since the last look.\n\n| Plan | Before | Now |\n|---|---|---|\n| Starter | $15 | $15 |\n| **Pro** | **$39** | **$49** |\n| Enterprise | Talk to us | Talk to us |\n\nThe limits on Pro are the same. The page doesn’t say what happens to customers already on $39. Borealis and Cinder are unchanged.', watch.lastRun!.id),
    [`/sessions/${DEPS}/events`]: log(DEPS, 'tn_demo0deps01', now - 20 * DAY, { actor: me }, 'Every night at 2, update the dependencies that have a patch release and open a pull request.', ['Run `npm outdated`'], 'Done: it runs every night at 2:00. You’ll see a pull request when there is one.'),
  }

  const before = new Map<string, ScheduleRow>()
  /** The reply to a write on a schedule, and what the feed then says; null for another path. */
  const write = (path: string, body: Record<string, unknown>, next: () => number): { reply: Record<string, unknown>; rows: Row[]; gone: { kind: Row['kind']; id: string }[] } | null => {
    const back = /^\/work\/ops\/([^/]+)\/undo$/.exec(path)
    const was = back && before.get(back[1])
    if (was) {
      const version = next()
      const s = Object.assign(schedules.find((x) => x.id === was.id)!, was, { version })
      return { reply: { version }, rows: [{ ...s }], gone: [] }
    }
    const m = /^\/work\/threads\/[^/]+\/schedules\/([^/]+)(?:\/(end|runs))?$/.exec(path)
    const s = m && schedules.find((x) => x.id === m[1])
    if (!m || !s) return null
    const version = next()
    const reply = { version, opId: `op_demo${version}`, value: s }
    before.set(reply.opId, { ...s })
    if (m[2] === 'end') return { reply, rows: [], gone: [{ kind: 'schedule', id: s.id }] }
    if (m[2] === 'runs') {
      const r = run(s, Date.now(), 'running', { manual: true, scheduledAt: null })
      runs.set(s.id, [r, ...(runs.get(s.id) ?? [])])
      s.lastRun = r
    } else {
      Object.assign(s, body)
      if (body.status) Object.assign(s, { statusReason: null, statusBy: body.status === 'paused' ? me : null })
      s.nextAt = s.status === 'active' && s.when.type !== 'event' ? iso(nextTimes(s.when, 1)[0]) : null
    }
    s.version = version
    return { reply, rows: [{ ...s }], gone: [] }
  }
  const read = (pathname: string): unknown => {
    const m = /^\/sessions\/[^/]+\/schedules\/([^/]+)\/runs$/.exec(pathname)
    return m ? { runs: runs.get(m[1]) ?? [], nextCursor: null } : events[pathname]
  }
  return { rows, read, write }
}

export type DemoSchedules = ReturnType<typeof demoSchedules>
