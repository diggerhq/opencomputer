import type { HighlightRow, OpRow, ProposalRow, Row, ServerFrame, SessionRow } from '@opencomputer/sdk/computer'
import type { DemoSchedules } from './demo-schedules'

// The person's actor in the demo host (work 182): what is sent Elsewhere is placed by a word or two of
// it, and the feed says where, as the server's `route` op does. Nothing here is a rule of the server.

const ME = 'usr_igor'
const FIRST = 1_000
const ASKED_MS = 1_400
// How long the thread at work takes to finish what it is doing.
const AT_WORK_MS = 8_000

const PLACES: { said: RegExp; to: string; why: string; atWork?: boolean; shared?: boolean }[] = [
  { said: /tax|vat/i, to: 'cs_demo0taxrules00', why: 'It is working out tax on invoices', atWork: true },
  { said: /bucket|staging/i, to: 'cs_demo0bucket0000', why: 'It renamed the bucket', shared: true },
  { said: /node|runtime/i, to: 'cs_demo0nodeup0000', why: 'It is upgrading Node, where this goes' },
  { said: /invoice|billing/i, to: 'cs_zt3hr4eb8m5m5zp7', why: 'It holds the billing work' },
]

const op = (id: string, version: number, name: OpRow['name'], sessionId: string | null, args: OpRow['args'], by = `user:${ME}`): OpRow => ({
  kind: 'op', id, version, at: Date.now(), by, name, args, inverse: null, fields: {}, sessionId, trackId: null, atSeq: null, undoneBy: null,
})

export function demoActor(o: {
  // The feed as recorded: its cursor and rows.
  feed: { to: string; rows: unknown[] }
  emit: (f: ServerFrame) => void
  // Plays a turn in a thread, for the words that reach it.
  play: (sid: string, turnId: string, input: string) => void
  // `?fake=schedules`: what it has, once the host is made.
  schedules: () => DemoSchedules | null
}) {
  let version = FIRST
  let at = o.feed.to
  const ops = new Map<string, OpRow>()
  const marks = new Map((o.feed.rows as Row[]).filter((r): r is HighlightRow => r.kind === 'highlight').map((r) => [r.id, r]))
  const sessions = new Map((o.feed.rows as Row[]).filter((r): r is SessionRow => r.kind === 'session').map((r) => [r.id, r]))
  const push = (rows: Row[], gone: { kind: Row['kind']; id: string }[] = []) => {
    const to = `f1.${version}`
    o.emit({ t: 'feed', from: at, to, rows, gone, version })
    at = to
  }
  const next = () => ++version
  const route = (id: string, change: Record<string, unknown>, more: Row[] = []) => {
    const was = ops.get(id)!
    const row = { ...was, version: next(), args: { ...was.args, ...change } }
    ops.set(id, row)
    push([...more, row])
  }
  const start = (text: string, parent: string | null): SessionRow => {
    const like = sessions.get('cs_demo0nodeup0000')!
    const now = new Date().toISOString()
    const row: SessionRow = { ...like, id: `cs_demo${version}`, version: next(), title: text.slice(0, 60), agentTitle: null, lastTurn: null, lastText: null, lastSeq: 0, lastAgentSeq: 0, blocked: false, status: 'running', parentSession: parent, position: Date.now(), createdAt: now, lastActiveAt: now }
    sessions.set(row.id, row)
    return row
  }
  const deliver = (id: string, to: string | null, under: string | null, why: string | null, waits = false) => {
    const text = ops.get(id)!.args.text as string
    const made = to ? null : start(text, under)
    const sid = to ?? made!.id
    const turnId = `tn_demo${version}`
    route(id, { state: 'sent', to: sid, started: !!made, turnId, why, waits }, made ? [made] : [])
    if (!waits) return o.play(sid, turnId, text)
    setTimeout(() => {
      // Sent elsewhere meanwhile: it never reads it.
      if (ops.get(id)!.args.turnId !== turnId) return
      route(id, { waits: false })
      o.play(sid, turnId, text)
    }, AT_WORK_MS)
  }

  // "Move …": two threads go under another, and the done one is offered.
  const inverse = new Map<string, SessionRow[]>()
  const offers = new Map<string, ProposalRow>()
  const arrange = (id: string) => {
    const under = 'cs_zt3hr4eb8m5m5zp7'
    const moved = ['cs_demo0taxrules00', 'cs_demo0bucket0000'].map((sid) => sessions.get(sid)!)
    const edit = `op_demoedit${version}`
    inverse.set(edit, moved)
    const rows = moved.map((s) => ({ ...s, version: next(), parentSession: under, position: Date.now() }))
    for (const s of rows) sessions.set(s.id, s)
    const node = sessions.get('cs_demo0nodeup0000')!
    const offer: ProposalRow = { kind: 'proposal', id: `prp_demo${version}`, version: next(), type: 'done', target: node.id, by: 'agent:cs_demo_actor', what: 'Mark this done', args: {}, state: 'open', at: Date.now() } as unknown as ProposalRow
    offers.set(offer.id, offer)
    const change = op(edit, next(), 'work.edit', null, { items: rows.map((s) => ({ thread: s.id, under })), why: 'As you asked' }, 'agent:cs_demo_actor')
    ops.set(edit, change)
    const name = (s: SessionRow) => s.title ?? s.agentTitle ?? ''
    route(id, { state: 'arranged', why: 'As you asked', edit: { op: edit, did: `Moved 2 threads under “${name(sessions.get(under)!)}”`, offers: [{ proposalId: offer.id, kind: 'done', what: `Mark “${name(node)}” done` }], left: null } }, [...rows, offer, change])
  }
  const putBack = (edit: string) => {
    const rows = inverse.get(edit)!.map((s) => ({ ...s, version: next() }))
    for (const s of rows) sessions.set(s.id, s)
    inverse.delete(edit)
    const undone = { ...ops.get(edit)!, version: next(), undoneBy: `op_undo${version}` }
    ops.set(edit, undone)
    push([...rows, undone])
  }

  return {
    // The reply to a write it knows; null for another.
    write(method: string, path: string, body: Record<string, unknown>): Record<string, unknown> | null {
      const scheduled = o.schedules()?.write(path, body, next)
      if (scheduled) {
        queueMicrotask(() => push(scheduled.rows, scheduled.gone))
        return scheduled.reply
      }
      const pref = /^\/work\/prefs\/(.+)$/.exec(path)
      if (pref && method === 'PUT') {
        const v = next()
        queueMicrotask(() => push([{ kind: 'pref', id: pref[1], version: v, member: ME, key: pref[1], value: body.value }]))
        return { version: v }
      }
      // A draft (work 215): the demo's boxes are this page's own; it is taken as saved.
      const draft = /^\/work\/drafts\/(.+)$/.exec(path)
      if (draft && method === 'PUT') return { value: { rev: next(), text: body.text } }
      // Writes go in order: one never answered would hold up those after it.
      const read = /^\/work\/reads\/(.+)$/.exec(path)
      if (read && method === 'PUT') {
        const v = next()
        queueMicrotask(() => push([{ kind: 'read', id: read[1], version: v, member: ME, sessionId: read[1], readSeq: Number(body.seq) }]))
        return { version: v }
      }
      const mark = /^\/work\/highlights\/(.+)$/.exec(path)
      if (mark && method === 'PUT') {
        const v = next()
        const { sid, seq, passage, on } = body as { sid: string; seq: number; passage: string; on: boolean }
        const have = [...marks.values()].find((h) => h.sessionId === sid && h.atSeq === seq && h.passage === passage)
        if (!on && have) {
          marks.delete(have.id)
          queueMicrotask(() => push([], [{ kind: 'highlight', id: have.id }]))
        }
        if (on && !have) {
          const row: HighlightRow = { kind: 'highlight', id: mark[1], version: v, sessionId: sid, atSeq: seq, passage, by: `user:${ME}`, createdAt: new Date().toISOString() }
          marks.set(row.id, row)
          queueMicrotask(() => push([row]))
        }
        return { version: v }
      }
      if (path === '/work/say') {
        const text = String(body.text)
        const from = (body.from as { sid: string } | undefined) ?? null
        const id = `op_demo${version}`
        const v = next()
        const row = op(id, v, 'route', from?.sid ?? null, { text, from, state: 'asking', to: null, started: false, turnId: null, why: null })
        ops.set(id, row)
        queueMicrotask(() => push([row]))
        setTimeout(() => {
          if (/^(move|put|tidy|clean)\b/i.test(text)) return arrange(id)
          const p = PLACES.find((x) => x.said.test(text) && x.to !== from?.sid)
          if (p?.shared) route(id, { state: 'confirm', to: p.to, why: p.why })
          else if (p) deliver(id, p.to, null, p.why, p.atWork)
          else if (from && /test|build/i.test(text)) deliver(id, null, from.sid, 'It follows from this conversation')
          else deliver(id, null, null, 'Nothing open covers it')
        }, ASKED_MS)
        return { opId: id, version: v }
      }
      // A message with "fail" in it is refused by the host, as when no runner came: it waits in the
      // session's inbox with the error, until sent again or dismissed.
      const turn = /^\/sessions\/([^/]+)\/turns$/.exec(path)
      const held = turn && sessions.get(turn[1])
      if (held && /fail/i.test(String(body.input))) {
        const entry = { id: String(body.id), kind: 'turn', by: `user:${ME}`, at: new Date().toISOString(), text: String(body.input), error: 'unavailable', message: 'The agent could not be started: no runner came.' }
        setTimeout(() => {
          const s = { ...sessions.get(held.id)!, version: next(), inbox: [...(sessions.get(held.id)!.inbox ?? []), entry] }
          sessions.set(s.id, s)
          push([s])
        }, 400)
        return {}
      }
      const gone = /^\/sessions\/([^/]+)\/asks\/([^/]+)\/dismiss$/.exec(path)
      const from = gone && sessions.get(gone[1])
      if (from && from.inbox?.some((i) => i.id === gone[2])) {
        const s = { ...from, version: next(), inbox: from.inbox.filter((i) => i.id !== gone[2]) }
        sessions.set(s.id, s)
        queueMicrotask(() => push([s]))
        return {}
      }
      const undo = /^\/work\/ops\/([^/]+)\/undo$/.exec(path)
      if (undo && inverse.has(undo[1])) {
        putBack(undo[1])
        return { version }
      }
      const accept = /^\/work\/proposals\/([^/]+)\/accept$/.exec(path)
      const offered = accept && offers.get(accept[1])
      if (offered) {
        const s = { ...sessions.get(offered.target)!, version: next(), doneAt: new Date().toISOString(), doneBy: `user:${ME}` as const }
        sessions.set(s.id, s)
        push([s, { ...offered, version: next(), state: 'accepted' }])
        return { version }
      }
      const m = /^\/work\/routes\/([^/]+)\/(confirm|correct)$/.exec(path)
      const was = m && ops.get(m[1])
      if (!m || !was) return null
      const edit = was.args.edit as { op: string } | undefined
      if (edit && inverse.has(edit.op)) putBack(edit.op)
      if (m[2] === 'confirm') deliver(was.id, was.args.to as string, null, was.args.why as string)
      else deliver(was.id, (body.to as string | undefined) ?? null, (body.under as string | undefined) ?? null, null)
      return { version }
    },
  }
}
