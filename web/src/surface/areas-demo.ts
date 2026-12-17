import { makeId, workIdOf, type Answer, type AskRow, type OpRow, type ResultRow, type Row, type SeenRow, type SessionRow, type WorkRow } from '@opencomputer/sdk/computer'
import { fixture, ME, NAME, ORG } from './areas-fixture'
import { FOCUS_DOING, focusLogs, withFocus } from './focus-fixture'
import { focusHost } from './focus-host'
import { addNeeds } from './areas-fixture-needs'
import { sessionsFixture } from './sessions-fixture'
import { demoConversations, runLive, type ConversationHost } from './sessions-live'
import { newSessionRow, newWorkRow } from './store/area-rows'
import type { AreasSource, SayArgs, SourceEvents, StartArgs, Status } from './store/areas-source'
import { clock } from './store/times'

// The demo of areas and work: an `AreasSource` over the fixture, held in
// memory, with a scripted answer to whatever is said in the box, in the manner
// of `demo-turn.ts`. A line to an area is received, wakes the area's session,
// is worked on and becomes one of three things: new work, a hand-on to work
// that exists, or an answer with a note made. A line to work is steered into
// it. The timing is a real turn's, made shorter. Nothing here reaches a server.

export type DemoState = 'offline' | 'outdated' | 'empty' | 'loading' | null

const SEEN_KEEP_MS = 10 * 60_000

// Work a line plainly asks for, by a word in it; anything else is titled from its first words.
const KNOWN: [RegExp, string, string][] = [
  [/\bcrm\b/i, 'CRM cleanup', 'Newest email wins where two records disagree.'],
  [/\bchangelog\b/i, 'December changelog', 'I will draft it from the merged pull requests.'],
  [/\bonboarding\b/i, 'Onboarding email refresh', 'I will start from the three emails people open least.'],
  [/\bsso\b.*\bramp\b|\bramp\b.*\bsso\b/i, 'SSO estimate for Ramp', 'I will ask Platform for the two unknowns first.'],
  [/\b(invoice|refund)s?\b/i, 'Refund policy note', 'I will write it against the current terms.'],
]

const QUESTION = /\?\s*$|^(what|where|how|why|which|who|when|is|are|do|does|did|can|could|should|any)\b/i

const STOP = new Set(['about', 'their', 'there', 'these', 'those', 'which', 'where', 'please', 'before', 'after', 'again', 'still', 'would', 'could', 'should'])

function titleOf(text: string): string {
  const line = text.split('\n')[0].replace(/[.!?]+$/, '').trim()
  const words = line.split(/\s+/).slice(0, 6).join(' ')
  const cut = words.length > 44 ? `${words.slice(0, 44).trimEnd()}…` : words
  return cut.charAt(0).toUpperCase() + cut.slice(1)
}

export function demoAreas(o: { state?: DemoState; now?: () => number } = {}): AreasSource {
  const now = o.now ?? (() => Date.now())
  const iso = (t = now()) => new Date(t).toISOString()
  const state = o.state ?? null

  const held = new Map<string, Row>()
  const key = (r: { kind: string; id: string }) => `${r.kind}:${r.id}`
  const seed = (): Row[] => {
    if (state === 'loading') return []
    const base = withFocus(fixture(now()), now())
    // More asks for "Needs you": both kinds, a plan and a secret (areas-fixture-needs.ts).
    addNeeds(base, now())
    // The in-depth view's sessions, laid over the fixture's (a later row replaces an earlier one).
    const all = [...base, ...sessionsFixture(now(), base)]
    if (state !== 'empty') return all
    // A person who has not started anything: the default area, and nothing in it.
    return all
      .filter((r) => (r.kind === 'area' && r.isDefault) || r.kind === 'pref')
      .map((r) => (r.kind === 'area' ? { ...r, sessionId: null } : r.kind === 'pref' ? { ...r, value: [] } : r))
  }
  for (const r of seed()) held.set(key(r), r)

  let on: SourceEvents | null = null
  // The transcripts open in the in-depth view (sessions-live.ts), told of every row written.
  const convos = new Set<ConversationHost>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (wait: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t)
      fn()
    }, wait)
    timers.add(t)
  }

  const get = <K extends Row['kind']>(kind: K, id: string) => held.get(`${kind}:${id}`) as Extract<Row, { kind: K }> | undefined
  // Write rows: each takes the next version, as the feed's would.
  const put = (...rows: Row[]) => {
    const out = rows.map((r) => ({ ...r, version: (held.get(key(r))?.version ?? 0) + 1 }))
    for (const r of out) held.set(key(r), r)
    on?.delta({ put: out })
    if (out.some((r) => r.kind === 'session' || r.kind === 'result')) for (const c of convos) c.rows([...held.values()])
  }
  const gone = (...rows: { kind: string; id: string }[]) => {
    for (const r of rows) held.delete(key(r))
    on?.delta({ gone: rows })
  }
  const patch = <K extends Row['kind']>(kind: K, id: string, p: Partial<Extract<Row, { kind: K }>>) => {
    const row = get(kind, id)
    if (row) put({ ...row, ...p })
  }
  const all = <K extends Row['kind']>(kind: K) => [...held.values()].filter((r): r is Extract<Row, { kind: K }> => r.kind === kind)

  const op = (name: string, o: Partial<OpRow>): OpRow => ({
    kind: 'op',
    id: makeId('op'),
    version: 0,
    at: now(),
    by: ME,
    // Not in this branch's `MutationName` table yet (design 025 8.4).
    name: name as OpRow['name'],
    args: {},
    inverse: null,
    fields: null,
    sessionId: null,
    trackId: null,
    atSeq: null,
    undoneBy: null,
    ...o,
  })

  // The next half hour at least `minutes` away: when the person hears next.
  const hearAt = (minutes: number) => Math.ceil((now() + minutes * 60_000) / 1_800_000) * 1_800_000

  // ---- turns ----

  // The turns queued behind what an area's session is doing, by session.
  const queue = new Map<string, (() => void)[]>()
  const busy = new Set<string>()

  const exchange = (sid: string, turnId: string, input: string, st: 'received' | 'starting' | 'working' | 'replied', reply: string | null = null, more?: string) => {
    const s = get('session', sid)
    if (!s) return
    const p: Partial<SessionRow> = {
      lastExchange: { turnId, input: input.replace(/\s+/g, ' ').slice(0, 300), by: ME, reply, state: st },
      lastActiveAt: iso(),
    }
    if (st === 'starting') p.status = 'starting'
    if (st === 'working') Object.assign(p, { status: 'running', activeTurnId: turnId })
    if (st === 'replied') Object.assign(p, { status: 'idle', activeTurnId: null, lastText: more ? `${reply}\n\n${more}` : reply })
    put({ ...s, ...p })
  }

  const startWorkRows = (areaId: string, session: string, title: string, aim: string, running: boolean): WorkRow => {
    const top = Math.min(0, ...all('work').filter((w) => w.areaId === areaId).map((w) => w.position)) - 1
    const work: WorkRow = {
      ...newWorkRow({ id: workIdOf(session), areaId, sessionId: session, title, by: ME, at: now(), position: top }),
      aim,
      stands: 'Reading what is there before changing anything',
      hearNextAt: iso(hearAt(50)),
    }
    const s: SessionRow = {
      ...(get('session', session) ?? newSessionRow({ id: session, title, owner: { id: ME, name: NAME }, at: now(), workId: work.id })),
      title,
      status: running ? 'running' : 'idle',
      activeTurnId: running ? makeId('tn') : null,
    }
    put(s, work)
    return work
  }

  // What a line said to an area becomes, once the area's session has read it.
  const place = (sid: string, areaId: string, turnId: string, text: string) => {
    const cause = { session: sid, turn: turnId }
    const areaName = get('area', areaId)?.name ?? 'this area'
    const open = all('work').filter((w) => w.areaId === areaId && w.endedAt === null && w.lapsedAt === null)
    const words = text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 5 && !STOP.has(w))
    const about = open.find((w) =>
      (w.title ?? '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .some((t) => t.length >= 5 && words.includes(t)),
    )
    const known = KNOWN.find(([re]) => re.test(text))

    if (QUESTION.test(text.trim()) && !known) {
      // An answer, and a note of it.
      const running = open.filter((w) => get('session', w.sessionId)?.status === 'running').length
      const res: ResultRow = {
        kind: 'result',
        id: makeId('res'),
        version: 0,
        sessionId: sid,
        type: 'document',
        ref: `notes/${areaName.toLowerCase()}-${clock(now()).replace(':', '')}.md`,
        title: `${areaName}: where it stands`,
        state: null,
        stateAt: null,
        meta: null,
        pull: null,
        createdAt: iso(),
      }
      put(res, op('result.add', { by: sid, sessionId: sid, areaId, cause, args: { id: res.id } }))
      const lead = about
        ? `On '${about.title}': ${about.stands ?? 'nothing new since you last looked'}.`
        : `${open.length} pieces of work are open in ${areaName}, ${running} running right now.`
      return exchange(sid, turnId, text, 'replied', `${lead} I wrote the rest up as a note.`, 'The note lists each piece of work, what it waits on, and when you hear next.')
    }
    if (about && !known) {
      // A hand-on: the line belongs to work that exists.
      put(op('session.tell', { by: sid, sessionId: sid, workId: about.id, areaId, cause, args: { title: about.title } }))
      patch('work', about.id, { stateAt: iso() })
      const ws = get('session', about.sessionId)
      if (ws) put({ ...ws, lastExchange: { turnId: makeId('tn'), input: text.slice(0, 300), by: ME, reply: 'Taken into account.', state: 'replied' }, lastActiveAt: iso() })
      return exchange(sid, turnId, text, 'replied', `Passed to '${about.title}'; it will take that into account.`)
    }
    // New work.
    const session = makeId('cs')
    const title = known?.[1] ?? titleOf(text)
    const work = startWorkRows(areaId, session, title, text.slice(0, 300), true)
    put(op('work.start', { by: sid, sessionId: sid, workId: work.id, areaId, cause, args: { title }, inverse: { name: 'work.end', args: { work: work.id } } }))
    exchange(sid, turnId, text, 'replied', `Tracking it as ${title}. ${known?.[2] ?? 'I will read what is there first.'} You will hear at ${clock(hearAt(50))}.`)
    progress(work.id)
  }

  // New work settles: a first standing, then it rests until its promised time.
  const progress = (workId: string) => {
    later(9000, () => {
      const w = get('work', workId)
      if (!w || w.endedAt) return
      put({ ...w, stands: 'Found where to start; first pass under way', next: 'Finish the first pass and say what it found', stateAt: iso() })
    })
  }

  const runArea = (a: SayArgs, sid: string, areaId: string) => {
    const done = () => {
      busy.delete(sid)
      on?.doing(sid, null)
      queue.get(sid)?.shift()?.()
    }
    busy.add(sid)
    exchange(sid, a.turnId, a.text, 'starting')
    later(900, () => {
      exchange(sid, a.turnId, a.text, 'working')
      on?.doing(sid, 'Reading')
    })
    later(2600, () => on?.doing(sid, 'Looking at open work'))
    later(4800, () => {
      place(sid, areaId, a.turnId, a.text)
      done()
    })
  }

  const say = async (a: SayArgs) => {
    await sleep(350)
    if (status !== 'online') throw new Error('offline')
    let sid = a.session
    if (a.opens) {
      // `area.open`: the area's session is made on first use.
      const area = a.area ? get('area', a.area) : undefined
      if (!area) throw new Error('no such area')
      sid = area.sessionId ?? a.session
      if (!area.sessionId) put({ ...newSessionRow({ id: sid, title: area.name, owner: { id: ME, name: NAME }, at: now(), part: 'area' }) }, { ...area, sessionId: sid })
    }
    const s = get('session', sid)
    if (!s) throw new Error('no such session')
    const session = sid
    if (s.workId) {
      // Steered into the work's session.
      const was = { status: s.status, activeTurnId: s.activeTurnId }
      exchange(session, a.turnId, a.text, 'received')
      later(700, () => {
        exchange(session, a.turnId, a.text, 'working')
        on?.doing(session, 'Reading')
      })
      later(3200, () => {
        exchange(session, a.turnId, a.text, 'replied', 'Got it. I will work that in and say so in the next update.')
        on?.doing(session, null)
        // A session that was already working carries on.
        if (was.status === 'running') patch('session', session, was)
        if (s.workId) patch('work', s.workId, { stateAt: iso() })
      })
      return
    }
    const areaId = a.area ?? all('area').find((x) => x.sessionId === session)?.id
    if (!areaId) throw new Error('no such area')
    if (busy.has(session) && a.ifBusy !== 'interrupt') {
      // Queued behind what the area's session is doing.
      exchange(session, a.turnId, a.text, 'received')
      const list = queue.get(session) ?? []
      list.push(() => runArea(a, session, areaId))
      queue.set(session, list)
      return
    }
    queue.delete(session)
    exchange(session, a.turnId, a.text, 'received')
    later(500, () => runArea(a, session, areaId))
  }

  const start = async (a: StartArgs) => {
    await sleep(350)
    if (status !== 'online') throw new Error('offline')
    const title = KNOWN.find(([re]) => re.test(a.text))?.[1] ?? titleOf(a.text)
    const work = startWorkRows(a.area, a.session, title, a.text.slice(0, 300), false)
    put(op('work.start', { workId: work.id, areaId: a.area, sessionId: a.session, args: { title }, inverse: { name: 'work.end', args: { work: work.id } } }))
    exchange(a.session, a.turnId, a.text, 'starting')
    later(900, () => {
      exchange(a.session, a.turnId, a.text, 'working')
      on?.doing(a.session, 'Reading')
    })
    later(4200, () => {
      exchange(a.session, a.turnId, a.text, 'replied', `On it. I will read what is there first; you will hear at ${clock(hearAt(50))}.`)
      on?.doing(a.session, null)
      patch('session', a.session, { status: 'running', activeTurnId: makeId('tn') })
      progress(work.id)
    })
  }

  // ---- mutations ----

  const endWork = (w: WorkRow, as: 'done' | 'dropped', by: string) => {
    put({ ...w, endedAt: iso(), endedAs: as, stateAt: iso() }, op('work.end', { by, workId: w.id, areaId: w.areaId, args: { work: w.id, as, title: w.title }, inverse: { name: 'work.reopen', args: { work: w.id } } }))
    // What was asked about ended work is void.
    for (const a of all('ask')) if (a.workId === w.id && a.state === 'open') put({ ...a, state: 'void', voidReason: 'the work ended', closedAt: iso() })
  }

  const answer = (ask: AskRow, ans: { choice?: string; text?: string }) => {
    put({ ...ask, state: 'answered', answer: ans, answeredBy: ME, closedAt: iso() })
    const choice = ask.options.find((x) => x.id === ans.choice)
    const work = ask.workId ? get('work', ask.workId) : undefined
    if (ask.source === 'product') {
      if (ans.choice === 'drop' && work) return endWork(work, 'dropped', ME)
      if (ans.choice === 'retry' && work) {
        patch('session', work.sessionId, { status: 'running', activeTurnId: makeId('tn') })
        patch('work', work.id, { stands: 'Picked up where it stopped', hearNextAt: iso(hearAt(40)), stateAt: iso() })
      }
      return
    }
    if (choice?.apply?.name === 'work.start' && ask.areaId) {
      const session = makeId('cs')
      const t = choice.apply.args.title
      const title = typeof t === 'string' ? t : ask.line
      const made = startWorkRows(ask.areaId, session, title, ask.line, true)
      put(op('work.start', { by: ask.sessionId, workId: made.id, areaId: ask.areaId, causeAsk: ask.id, args: { title }, inverse: { name: 'work.end', args: { work: made.id } } }))
      return progress(made.id)
    }
    if (work) {
      // The work takes the answer and carries on.
      const label = choice?.label ?? ans.text ?? ''
      patch('session', work.sessionId, { status: 'running', activeTurnId: makeId('tn') })
      patch('work', work.id, { stands: `Going with: ${label}`, hearNextAt: iso(hearAt(40)), stateAt: iso() })
    }
  }

  const undo = (id: string) => {
    const o = get('op', id)
    if (!o || o.undoneBy) return
    const name = String(o.name)
    put({ ...o, undoneBy: makeId('op') })
    const w = o.workId ? get('work', o.workId) : undefined
    if (name === 'work.start' && w) gone({ kind: 'work', id: w.id }, { kind: 'session', id: w.sessionId })
    else if (name === 'work.end' && w) put({ ...w, endedAt: null, endedAs: null })
    else if (name === 'work.move' && w) put({ ...w, areaId: String((o.inverse as { args?: { areaId?: string } })?.args?.areaId ?? w.areaId) })
    else if (name === 'work.decided' && w) {
      // Reopened: the decision goes back to the work's session as a question.
      const line = String((o.args as { line?: string }).line ?? 'that decision')
      put({ ...w, stands: `Looking again at what it decided: ${line}`, stateAt: iso() })
      patch('session', w.sessionId, { status: 'running', activeTurnId: makeId('tn') })
    } else if (name === 'work.rename' && w) put({ ...w, title: String((o.inverse as { args?: { title?: string } })?.args?.title ?? w.title) })
  }

  const mutate = async (name: string, args: Record<string, unknown>) => {
    await sleep(120)
    if (status !== 'online') throw new Error('offline')
    const id = (k: string) => {
      const v = args[k]
      return typeof v === 'string' || typeof v === 'number' ? String(v) : ''
    }
    switch (name) {
      case 'seen.set': {
        const subject = id('subject')
        const was = get('seen', `${ME}:${subject}`)
        const t = now()
        // A second look within ten minutes is the same visit: `prevAt` stays.
        const same = was && t - Date.parse(was.at) < SEEN_KEEP_MS
        const row: SeenRow = {
          kind: 'seen',
          id: `${ME}:${subject}`,
          version: 0,
          member: ME,
          subject,
          at: iso(t),
          prevAt: args.all ? iso(t) : same ? was.prevAt : (was?.at ?? null),
        }
        return put(row)
      }
      case 'pref.set':
        return put({ kind: 'pref', id: `${ME}:${id('key')}`, version: 0, member: ME, key: id('key'), value: args.value })
      case 'ask.answer': {
        const ask = get('ask', id('ask'))
        if (!ask || ask.state !== 'open') throw new Error('it was already answered')
        return answer(ask, args.answer as { choice?: string; text?: string })
      }
      case 'area.create':
        return put({
          kind: 'area',
          id: id('id'),
          version: 0,
          owner: ME,
          name: id('name'),
          heldTo: null,
          instructions: '',
          nameBy: ME,
          heldBy: null,
          sessionId: null,
          isDefault: false,
          archivedAt: null,
          createdAt: iso(),
        })
      case 'work.end': {
        const w = get('work', id('work'))
        if (w && !w.endedAt) endWork(w, args.as === 'dropped' ? 'dropped' : 'done', ME)
        return
      }
      case 'work.reopen': {
        const w = get('work', id('work'))
        if (!w) return
        // Undoing a "done" returns the work to finished; reopening returns it to open work.
        return put({ ...w, endedAt: null, endedAs: null, lapsedAt: null, ...(args.undo ? {} : { finishedAt: null, finishLine: null }), stateAt: iso() })
      }
      case 'work.keep':
        return patch('work', id('work'), { keep: true, lapsedAt: null })
      case 'work.move': {
        const w = get('work', id('work'))
        if (!w) return
        return put({ ...w, areaId: id('areaId') }, op('work.move', { workId: w.id, areaId: id('areaId'), args: { title: w.title, areaId: id('areaId') }, inverse: { name: 'work.move', args: { work: w.id, areaId: w.areaId } } }))
      }
      case 'work.rename': {
        const w = get('work', id('work'))
        if (!w) return
        return put(
          { ...w, title: id('title'), titleBy: ME },
          op('work.rename', { workId: w.id, args: { title: id('title') }, inverse: { name: 'work.rename', args: { work: w.id, title: w.title } } }),
        )
      }
      case 'undo':
        return undo(id('op'))
      // The in-depth view's menu (design 025 section 5.6).
      case 'session.stop': {
        const sid = id('session')
        for (const c of convos) c.stop(sid)
        return stopSession(sid)
      }
      case 'session.rename':
        return patch('session', id('session'), { title: id('title'), titleBy: 'user' })
      case 'session.access': {
        const mode = id('mode')
        if (mode !== 'owner' && mode !== 'org') throw new Error('unknown access')
        return patch('session', id('session'), { access: { mode, people: [] } })
      }
      case 'session.delete': {
        const s = get('session', id('session'))
        if (!s || s.part !== 'helper') throw new Error('only a helper can be deleted')
        on?.doing(s.id, null)
        return gone({ kind: 'session', id: s.id })
      }
    }
  }

  // ---- harness asks: what a session asked through its harness ----

  const closeHarness = (sid: string, askId: string, answer: Answer | { secret: string } | null) => {
    const s = get('session', sid)
    const ask = s?.asks.find((a) => a.id === askId)
    if (!s || !ask) throw new Error('no such ask')
    if (ask.status !== 'open') throw new Error('it was already answered')
    const asks = s.asks.map((a) => (a.id === askId ? { ...a, status: answer ? ('answered' as const) : ('dismissed' as const), answer, closedAt: iso(), closedBy: { id: ME, name: NAME, via: 'web', client: null } } : a))
    const goes = !!answer && !('decision' in answer && answer.decision === 'deny')
    const next: SessionRow = { ...s, asks, status: goes ? 'running' : 'idle', activeTurnId: goes ? s.activeTurnId : null, lastActiveAt: iso() }
    put(next)
    const w = s.workId ? get('work', s.workId) : undefined
    if (!w) return
    const text = (v: unknown, or: string) => (typeof v === 'string' && v ? v : or)
    const what = text(ask.approval?.title ?? ask.secret?.title, 'that').replace(/^(Review|Needs) the /, 'the ')
    const plan = ask.approval?.toolName === 'ExitPlanMode'
    const stands = !answer
      ? `Holding: you dismissed ${what}`
      : !goes
        ? plan
          ? 'Back to planning, with what you said in mind'
          : `Holding: you did not allow it; looking for another way`
        : plan
          ? 'Plan approved; step 1 under way'
          : ask.kind === 'secret'
            ? 'Key saved; validating the EU VAT IDs'
            : `Allowed: ${text(ask.approval?.title, 'running it')}`
    put({ ...w, stands, hearNextAt: goes ? iso(hearAt(40)) : w.hearNextAt, stateAt: iso() })
  }

  const answerSession = async (a: { session: string; ask: string; answer: Answer | null }) => {
    await sleep(200)
    if (status !== 'online') throw new Error('offline')
    closeHarness(a.session, a.ask, a.answer)
  }
  const setSecret = async (a: { session: string; name: string; value: string; file: boolean }) => {
    await sleep(500)
    if (status !== 'online') throw new Error('offline')
    const ask = get('session', a.session)?.asks.find((x) => x.status === 'open' && x.kind === 'secret' && x.secret?.name === a.name)
    // The value goes nowhere: the demo keeps only that it was given.
    if (ask) closeHarness(a.session, ask.id, { secret: a.name })
  }
  const attach = async (a: { session: string; file: File }) => {
    await sleep(700)
    if (status !== 'online') throw new Error('offline')
    if (!get('session', a.session)) throw new Error('no such session')
    return makeId('at')
  }

  // ---- the in-depth view's sessions ----

  const stopSession = (sid: string) => {
    const s = get('session', sid)
    if (!s || (s.status !== 'running' && s.status !== 'starting' && s.status !== 'waiting')) return
    on?.doing(sid, null)
    put({
      ...s,
      status: 'idle',
      activeTurnId: null,
      subagents: [],
      asks: s.asks.filter((a) => a.status !== 'open'),
      lastActiveAt: iso(),
      lastTurn: { id: s.activeTurnId ?? makeId('tn'), status: 'cancelled', endedAt: iso(), text: null, error: null, reason: 'interrupted', forced: false },
    })
  }
  // Sessions the transcript's box set running, which end when their turn does.
  const played = new Set<string>()
  const conversations = () => {
    const c = demoConversations({
      principal: { org: ORG, subject: ME },
      name: NAME,
      rows: () => [...held.values()],
      acts: {
        answered(sid, askId, allow) {
          const s = get('session', sid)
          if (!s) return
          put({ ...s, asks: s.asks.filter((a) => a.id !== askId), status: 'running', lastActiveAt: iso() })
          later(allow ? 6000 : 2500, () =>
            exchangeDone(sid, allow ? 'The backfill ran against the replica: every November total matches Stripe to the cent.' : 'Understood: I will check the totals from the exported CSVs instead.'),
          )
        },
        replied(sid, input, phase, reply) {
          const s = get('session', sid)
          if (!s) return
          const turnId = s.lastExchange?.state === 'working' ? s.lastExchange.turnId : makeId('tn')
          const lastExchange = { turnId, input: input.replace(/\s+/g, ' ').slice(0, 300), by: ME, reply: reply ?? null, state: phase }
          if (phase === 'working' && s.status !== 'running') {
            played.add(sid)
            return put({ ...s, lastExchange, status: 'running', activeTurnId: turnId, lastActiveAt: iso() })
          }
          if (played.delete(sid)) return put({ ...s, lastExchange, status: 'idle', activeTurnId: null, lastText: reply ?? s.lastText, lastActiveAt: iso() })
          put({ ...s, lastExchange, lastActiveAt: iso() })
        },
        stopped: (sid) => stopSession(sid),
      },
    })
    convos.add(c)
    return {
      host: c,
      close: () => {
        convos.delete(c)
        c.close()
      },
    }
  }
  const exchangeDone = (sid: string, text: string) => {
    const s = get('session', sid)
    if (s) put({ ...s, status: 'idle', activeTurnId: null, lastText: text, lastActiveAt: iso(), lastTurn: { id: makeId('tn'), status: 'completed', endedAt: iso(), text, error: null, reason: null, forced: null } })
  }

  let status: Status = 'connecting'
  const sleep = (wait: number) => new Promise<void>((r) => later(wait, r))

  return {
    principal: { org: ORG, subject: ME },
    name: NAME,
    models: [
      { id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', default: true },
      { id: 'claude-opus-4-5', label: 'Opus 4.5' },
      { id: 'gpt-5.1-codex', label: 'GPT-5.1 Codex' },
    ],
    modes: [
      { id: 'default', label: 'Ask before changes', default: true },
      { id: 'acceptEdits', label: 'Edit freely' },
      { id: 'plan', label: 'Plan first' },
    ],
    cached: () => [...held.values()],
    open(events) {
      on = events
      const stopLive = runLive({
        alive: (sid) => {
          const s = get('session', sid)
          return s?.status === 'running' || s?.status === 'starting'
        },
        doing: (sid, what) => on?.doing(sid, what),
        touch: (sid) => patch('session', sid, { lastActiveAt: iso() }),
      })
      status = state === 'offline' || state === 'outdated' ? state : state === 'loading' ? 'connecting' : 'online'
      const first = setTimeout(() => {
        events.status(status)
        if (state !== 'loading') events.delta({ put: [...held.values()] })
        if (state === null) for (const [sid, what] of Object.entries(FOCUS_DOING)) events.doing(sid, what)
      }, 0)
      return () => {
        on = null
        stopLive()
        clearTimeout(first)
        for (const t of timers) clearTimeout(t)
        timers.clear()
      }
    },
    say,
    start,
    mutate,
    sessions: () => focusHost({ principal: { org: ORG, subject: ME }, name: NAME, rows: () => [...held.values()], logs: () => focusLogs([...held.values()], now()) }),
    answerSession,
    setSecret,
    attach,
    conversations,
  }
}
