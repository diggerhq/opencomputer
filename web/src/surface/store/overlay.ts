import {
  derive,
  type MutationArgs,
  type MutationName,
  type Pending,
  type ScheduleRow,
  type SessionRow,
} from '@opencomputer/sdk/computer'
import { Draft, readRow, type Rows } from './rows'
import { nextTimes } from './schedule-words'

// What each of the person's unconfirmed writes does to the rows, applied
// locally until the feed confirms it (spec 42.2). One function per mutation of
// the table, shared with nothing on the server: each need only be right for
// what the screen draws. Placement is on the session (design 026 6.1).

type Ctx = { me: string; at: number }
type Apply<N extends MutationName> = (
  d: Draft,
  a: MutationArgs[N],
  c: Ctx,
) => void

const iso = (c: Ctx) => new Date(c.at).toISOString()

// What derive reads, from the draft as it stands.
const ixOfDraft = (d: Draft) =>
  derive.index<SessionRow>({ threads: d.all('session'), needs: d.all('need'), schedules: d.all('schedule'), proposals: d.all('proposal') })

// Done closes the thread and every open thread under it, voids what they asked (design 026 5.4) and ends their schedules (027 5.6).
const closeThread = (d: Draft, sid: string, outcome: string | undefined, c: Ctx) => {
  const ix = ixOfDraft(d)
  const closing = [sid, ...derive.closedByDone(ix, sid).threads.map((t) => t.id)]
  for (const id of closing) {
    const s = d.get('session', id)
    if (!s || (s.doneAt && id !== sid)) continue
    d.patch('session', id, { doneAt: iso(c), outcome: outcome ?? 'done', doneBy: c.me })
  }
  const closed = new Set(closing)
  for (const n of [...d.all('need')]) if (closed.has(n.sessionId) && n.state === 'open') d.patch('need', n.id, { state: 'void' })
  for (const p of [...d.all('proposal')])
    if (closed.has(p.target) && p.state === 'open') d.patch('proposal', p.id, { state: p.type === 'done' ? 'accepted' : 'void' })
  for (const s of [...d.all('schedule')]) if (closed.has(s.sessionId)) d.delete('schedule', s.id)
}

const reopen = (d: Draft, sid: string, c: Ctx) =>
  d.patch('session', sid, { doneAt: null, outcome: null, doneBy: null, earlierAt: null, broughtBackAt: iso(c) })

const place = (d: Draft, sid: string, parent: string | null, c: Ctx) => {
  d.patch('session', sid, { parentSession: parent, placedBy: c.me, position: c.at })
  // A top-level thread with a thread under it is a thing from then on.
  const p = parent ? d.get('session', parent) : undefined
  if (p && !p.thingSince) d.patch('session', p.id, { thingSince: iso(c) })
}

const nothing = () => {}

const nextAt = (s: ScheduleRow, c: Ctx): string | null => {
  const at = s.status === 'active' ? nextTimes(s.when, 1, c.at)[0] : undefined
  return at === undefined || (s.endsAt && at >= Date.parse(s.endsAt)) ? null : new Date(at).toISOString()
}

// Puts away the question or suggestion on screen; with none left, the summary and the replies too (work 189).
const putAway = (d: Draft, a: MutationArgs['page.dismiss'], c: Ctx) => {
  if (a.needId) d.patch('need', a.needId, { state: 'void', answer: { via: 'dismiss' }, answeredBy: c.me, answeredAt: iso(c) })
  if (a.proposalId) d.patch('proposal', a.proposalId, { state: 'dismissed' })
  const left = [...d.all('need')].some((n) => n.sessionId === a.sid && n.state === 'open') || [...d.all('proposal')].some((p) => p.target === a.sid && p.state === 'open')
  const page = d.get('session', a.sid)?.page
  if (!left) d.patch('session', a.sid, { page: { summary: null, at: null, ...page, replies: [], hiddenAt: iso(c) } })
}

const TABLE: { [N in MutationName]: Apply<N> } = {
  'thread.rename': (d, a, c) =>
    d.patch('session', a.sid, { title: a.title, titleBy: c.me }),
  'thread.place': (d, a, c) => place(d, a.sid, a.parent ?? null, c),
  'thread.done': (d, a, c) => closeThread(d, a.sid, a.outcome, c),
  'thread.reopen': (d, a, c) => reopen(d, a.sid, c),
  'thread.keep': (d, a) =>
    d.patch('session', a.sid, a.keep ? { keep: true, earlierAt: null } : { keep: false }),
  // Its own proposal to finish ends when it becomes a bot: a bot does not end by itself (design 028 5.7).
  'thread.bot': (d, a) => {
    d.patch('session', a.sid, a.bot ? { bot: true, earlierAt: null } : { bot: false })
    if (a.bot)
      for (const p of [...d.all('proposal')])
        if (p.target === a.sid && p.type === 'done' && p.state === 'open' && p.by === `agent:${a.sid}`) d.patch('proposal', p.id, { state: 'void' })
  },
  // An agent's, never the person's.
  'thread.ready': nothing,
  'thread.attention': nothing,
  'thread.writers': nothing,
  // The threads under it are deleted with it, or kept, moved up to where it was.
  'thread.delete': (d, a) => {
    const ix = ixOfDraft(d)
    const gone = [a.sid]
    if (a.threads === 'delete') gone.push(...derive.descendantsOf(ix, a.sid).map((t) => t.id))
    // Kept ones become top-level (the mutation table's word).
    else for (const k of derive.childrenOf(ix, a.sid)) d.patch('session', k.id, { parentSession: null })
    for (const id of gone) d.delete('session', id)
    const set = new Set(gone)
    for (const r of [...d.all('result')]) if (set.has(r.sessionId)) d.delete('result', r.id)
    for (const n of [...d.all('need')]) if (set.has(n.sessionId)) d.delete('need', n.id)
    for (const n of [...d.all('note')]) if (set.has(n.sessionId)) d.delete('note', n.id)
    for (const p of [...d.all('arrangement')]) if (set.has(p.sessionId)) d.delete('arrangement', p.id)
    for (const p of [...d.all('proposal')]) if (set.has(p.target)) d.delete('proposal', p.id)
    for (const h of [...d.all('highlight')]) if (set.has(h.sessionId)) d.delete('highlight', h.id)
    for (const s of [...d.all('schedule')]) if (set.has(s.sessionId)) d.delete('schedule', s.id)
  },
  // One row per passage, found by its place and words, as the server finds it.
  'highlight.set': (d, a, c) => {
    const have = [...d.all('highlight')].find((h) => h.sessionId === a.sid && h.atSeq === a.seq && h.passage === a.passage)
    if (!a.on) return have && d.delete('highlight', have.id)
    if (!have)
      d.set({ kind: 'highlight', id: a.highlightId, version: 0, sessionId: a.sid, atSeq: a.seq, passage: a.passage, by: `user:${c.me}`, createdAt: iso(c) })
  },
  'page.set': (d, a, c) => {
    // The summary and the replies are the agent's.
    for (const { id: thing, visible } of a.items ?? []) {
      if (visible === undefined) continue
      const id = `${a.sid}:${thing}`
      const version = d.get('arrangement', id)?.version ?? 0
      d.set({ kind: 'arrangement', id, version, sessionId: a.sid, thing, visible, setBy: c.me })
    }
  },
  // Tracks are gone (design 026): nothing here sends these.
  'track.create': nothing,
  'track.rename': nothing,
  'track.set_stand': nothing,
  'track.done': nothing,
  'track.reopen': nothing,
  'track.keep': nothing,
  'track.dissolve': nothing,
  'track.delete': nothing,
  'read.set': (d, a, c) => {
    const have = readRow((id) => d.get('read', id), c.me, a.sid)
    if (have && have.readSeq >= a.seq) return
    d.set({ kind: 'read', id: have?.id ?? a.sid, version: have?.version ?? 0, member: c.me, sessionId: a.sid, readSeq: a.seq })
  },
  'pref.set': (d, a, c) => {
    const have = readRow((id) => d.get('pref', id), c.me, a.key)
    d.set({ kind: 'pref', id: have?.id ?? a.key, version: have?.version ?? 0, member: c.me, key: a.key, value: a.value })
  },
  'doc.save': (d, a) => {
    const id = a.sid ?? a.tid
    if (!id) return
    if (d.get('doc', id)) d.patch('doc', id, { rev: a.baseRev + 1, text: a.text, ...(a.spans ? { spans: a.spans } : {}) })
    else d.set({ kind: 'doc', id, version: 0, trackId: id, sessionId: id, rev: a.baseRev + 1, text: a.text, spans: a.spans ?? [] })
  },
  'result.add': nothing,
  'review.save': nothing,
  // GitHub merges it; until the feed says so, the chip says it is on its way.
  'result.merge': (d, a, c) => {
    const r = d.get('result', a.resultId)
    if (r) d.patch('result', a.resultId, { pull: { ...r.pull, merging: { by: `user:${c.me}`, at: Date.now(), head: a.head ?? '' } } })
  },
  'result.revert': (d, a, c) => {
    const r = d.get('result', a.resultId)
    if (r) d.patch('result', a.resultId, { pull: { ...r.pull, reverting: { by: `user:${c.me}`, at: Date.now() } } })
  },
  // An agent's, never the person's.
  'page.dismiss': putAway,
  'proposal.create': nothing,
  'proposal.accept': (d, a, c) => {
    const p = d.get('proposal', a.proposalId)
    if (!p || p.state !== 'open') return
    d.patch('proposal', p.id, { state: 'accepted' })
    const args = p.args ?? {}
    if (p.type === 'done' || p.type === 'wrap') closeThread(d, p.target, undefined, c)
    else if (p.type === 'move') place(d, p.target, typeof args.parent === 'string' ? args.parent : null, c)
    else if (p.type === 'edit' && typeof args.text === 'string') {
      const doc = d.get('doc', p.target)
      if (doc) d.patch('doc', doc.id, { text: args.text, rev: doc.rev + 1 })
    }
  },
  'proposal.dismiss': (d, a) =>
    d.patch('proposal', a.proposalId, { state: 'dismissed' }),
  // The inverse is the server's to work out; the op is shown as undone and
  // the rows follow when the feed confirms.
  undo: (d, a, c) => d.patch('op', a.opId, { undoneBy: c.me }),
  'need.answer': (d, a, c) =>
    d.patch('need', a.needId, {
      state: 'answered',
      answer: { ...(a.option !== undefined ? { option: a.option } : {}), ...(a.text ? { text: a.text } : {}), via: a.option != null ? 'choice' : 'reply' },
      answeredBy: c.me,
      answeredAt: iso(c),
    }),
  'need.withdraw': (d, a) => d.patch('need', a.needId, { state: 'withdrawn' }),
  // Until the server's own op arrives: the receipt, looking for a place.
  say: (d, a, c) =>
    d.set({
      kind: 'op', id: `say:${c.at}`, version: 0, at: c.at, by: `user:${c.me}`, name: 'route', inverse: null, fields: {}, sessionId: a.from?.sid ?? null, trackId: null, atSeq: null, undoneBy: null,
      args: { text: a.text, from: a.from ?? null, state: 'asking', to: null, started: false, turnId: null, why: null },
    }),
  'route.confirm': (d, a) => {
    const op = d.get('op', a.opId)
    if (op) d.patch('op', op.id, { args: { ...op.args, state: 'sent' } })
  },
  'route.correct': (d, a) => {
    const op = d.get('op', a.opId)
    if (op) d.patch('op', op.id, { args: { ...op.args, state: a.to ? 'sent' : 'asking', to: a.to ?? null, started: false, why: null, waits: false, edit: undefined } })
  },
  // Set by an agent, or by the API: the page has no form for one (design 027 4.1).
  'schedule.set': nothing,
  // The next time is the server's to say; a paused one has none.
  'schedule.change': (d, a, c) => {
    const { scheduleId, status, when, input, action, overlap, endsAt } = a
    const s = d.get('schedule', scheduleId)
    if (!s) return
    const change: Partial<ScheduleRow> = Object.fromEntries(Object.entries({ when, input, action, overlap, endsAt }).filter(([, v]) => v !== undefined))
    if (status && status !== s.status) {
      Object.assign(change, { status, statusReason: null, statusBy: status === 'paused' ? { id: c.me, name: null, via: 'app', client: null } : null })
      if (status === 'paused') change.nextAt = null
    }
    if (a.when || status === 'active') change.nextAt = nextAt({ ...s, ...change }, c)
    d.patch('schedule', scheduleId, change)
  },
  'schedule.end': (d, a) => d.delete('schedule', a.scheduleId),
  // The run it starts is the server's to make.
  'schedule.fire': nothing,
  // The actor's, never the person's.
  'route.answer': nothing,
  'work.edit': nothing,
  'work.done': nothing,
  'grant.ask': nothing,
}

const newSession = (p: Extract<Pending, { kind: 'session' }>, me: string): SessionRow => {
  const at = new Date(p.at).toISOString()
  return {
    kind: 'session',
    id: p.sessionId,
    version: 0,
    title: (p.body.input ?? '').slice(0, 80),
    status: 'starting',
    archived: false,
    owner: { id: me, name: '', email: null },
    origin: { type: 'app', client: null, slack: null },
    // No mode asked for runs with full access: the server's default, as the feed will say.
    settings: { model: p.body.model ?? null, effort: p.body.effort ?? null, mode: p.body.mode ?? 'bypassPermissions', speed: null },
    metadata: {},
    activeTurnId: null,
    queued: [],
    asks: [],
    subagents: [],
    lastTurn: null,
    lastText: null,
    context: { usedTokens: null, windowTokens: null },
    lastSeq: 0,
    logEpoch: 0,
    epochStartSeq: 0,
    createdAt: at,
    lastActiveAt: at,
    syncedAt: null,
    urls: { dashboard: null },
    titleBy: null,
    agentTitle: null,
    lastAgentSeq: 0,
    blocked: false,
    inbox: [],
    machine: '',
    role: null,
    parentSession: p.body.parent ?? null,
    bot: false,
    position: p.at,
    placedBy: me,
    doneAt: null,
    doneBy: null,
    outcome: null,
    keep: false,
    broughtBackAt: null,
    earlierAt: null,
    thingSince: null,
    wasTrack: null,
    page: { summary: null, at: null, replies: [], hiddenAt: null },
  }
}

export function overlay(rows: Rows, pending: Pending[], me: string): Rows {
  if (!pending.length) return rows
  const d = new Draft(rows)
  for (const p of pending) {
    const c = { me, at: p.at }
    if (p.kind === 'mutation') {
      const apply = TABLE[p.name] as Apply<MutationName> | undefined
      apply?.(d, p.args as never, c)
    } else if (p.kind === 'session') {
      if (!d.get('session', p.sessionId)) d.set(newSession(p, me))
    } else if (p.kind === 'turn') {
      // A reply returns a thread to Working (T7). It answers every open need of
      // the thread (design 026 5.2), and reopens it and its Done ancestors.
      const s = d.get('session', p.sessionId)
      if (!s) continue
      if (s.status !== 'running' && s.status !== 'starting') d.patch('session', s.id, { status: 'running' })
      if (s.earlierAt) d.patch('session', s.id, { earlierAt: null })
      // The suggested replies were for before it.
      if (s.page?.replies.length) d.patch('session', s.id, { page: { ...s.page, replies: [] } })
      for (const t of derive.reopenedBy(ixOfDraft(d), s.id)) reopen(d, t.id, c)
      // It says "not yet" to the thread's own finish.
      for (const f of [...d.all('proposal')])
        if (f.target === s.id && f.type === 'done' && f.state === 'open' && f.by === `agent:${s.id}`) d.patch('proposal', f.id, { state: 'dismissed' })
      for (const n of [...d.all('need')])
        if (n.sessionId === s.id && n.state === 'open')
          d.patch('need', n.id, { state: 'answered', answer: { text: p.input, via: 'reply' }, answeredBy: me, answeredAt: new Date(p.at).toISOString() })
    } else if (p.kind === 'answer' || p.kind === 'dismiss') {
      const s = d.get('session', p.sessionId)
      if (s) {
        const asks = s.asks.filter((a) => a.id !== p.askId)
        d.patch('session', s.id, {
          asks,
          // A dismiss can also name a message the host refused: it leaves the inbox.
          ...(p.kind === 'dismiss' ? { inbox: s.inbox.filter((i) => i.id !== p.askId) } : {}),
          blocked: asks.some((a) => a.status === 'open'),
          status: p.kind === 'answer' ? 'running' : s.status,
        })
      }
    } else if (p.kind === 'settings') {
      const s = d.get('session', p.sessionId)
      const { access, ...settings } = p.settings
      if (s) d.patch('session', s.id, { settings: { ...s.settings, ...settings }, ...(access && { access: { mode: access.mode, people: access.people ?? [] } }) })
    } else if (p.kind === 'interrupt') {
      const s = d.get('session', p.sessionId)
      if (s && (s.status === 'running' || s.status === 'starting'))
        d.patch('session', s.id, { status: 'idle' })
    }
  }
  return d.done()
}
