import { describe, expect, it } from 'vitest'
import type { ApiEvent, OpRow } from '@opencomputer/sdk/computer'
import { buildTranscript, isCompacting, opLines, refusedNow, unsent, type Item } from './transcript'

// The settled pattern: every message stays in view; the steps and thinking of
// a turn are one line, last while it runs and above its answer once it ended.

let seq = 0
const ev = (type: string, turnId: string, data: Record<string, unknown> = {}): ApiEvent =>
  ({ id: `ev${++seq}`, seq, type, turnId, sessionId: 'cs_1', createdAt: new Date(seq * 1000).toISOString(), data, actor: null })

// The person's messages the agent has not read yet (work 134).
describe('delivery', () => {
  type User = Extract<Item, { kind: 'user' }>
  const users = (items: Item[]) => items.filter((i): i is User => i.kind === 'user')
  const start = () => [ev('message.received', 't1', { input: 'Fix it' }), ev('turn.started', 't1')]
  const steer = (input: string, turnId = 't1') => ev('message.received', turnId, { input, delivery: 'steered' })

  it('of two steers, the one read moves and the other still waits, in order', () => {
    const a = steer('First')
    const items = buildTranscript([...start(), a, steer('Second'), ev('turn.steered', 't1', { messageSeq: a.seq })])
    expect(users(items).map((u) => [u.text, u.state])).toEqual([
      ['Fix it', undefined],
      ['First', undefined],
      ['Second', 'waiting'],
    ])
  })

  it('a compaction shows as a running step a message waits for, until it is done, stopped or given up', () => {
    const work = (items: Item[]) => items.flatMap((i) => (i.kind === 'work' ? i.entries : [])).filter((e) => e.kind === 'step').map((e) => [e.title, e.status])
    const during = [...start(), ev('session.compaction_started', 't1'), steer('Use pnpm'), ev('message.received', 't2', { input: 'Next', delivery: 'queued' }), ev('turn.cancelled', 't2')]
    const items = buildTranscript(during)
    expect(work(items)).toEqual([['Compacting the conversation', 'running']])
    expect(users(items).find((u) => u.text === 'Use pnpm')).toMatchObject({ state: 'waiting', behind: { compacting: true } })
    expect(isCompacting(during)).toBe(true)
    for (const [end, step] of [
      [ev('session.compacted', 't1'), ['Compacted the conversation', 'done']],
      [ev('turn.cancelled', 't1'), ['Compacting stopped before it finished', 'done']],
      [ev('tool.started', 't1', { callId: 'c', title: 'Run' }), ['Compact the conversation', 'failed']],
    ] as const) {
      const after = [...during, end]
      expect(work(buildTranscript(after))[0]).toEqual(step)
      expect(isCompacting(after)).toBe(false)
    }
  })

  it('steers not taken are read when their own turn ends, not another', () => {
    const waiting = (end: string) =>
      buildTranscript([...start(), steer('Use pnpm'), ev('message.received', 't2', { input: 'Other', delivery: 'queued' }), ev(end, 't2')])
    expect(users(waiting('turn.completed')).find((u) => u.text === 'Use pnpm')).toMatchObject({ state: 'waiting' })
    for (const end of ['turn.completed', 'turn.failed']) {
      const items = buildTranscript([...start(), steer('Use pnpm'), ev(end, 't1')])
      expect(users(items)[1]).not.toHaveProperty('state')
    }
  })

  it('a queued message is read when its own turn starts, or comes before Stopped when withdrawn', () => {
    const queued = ev('message.received', 't2', { input: 'Next', delivery: 'queued' })
    expect(buildTranscript([...start(), queued]).slice(-1)[0]).toMatchObject({ text: 'Next', state: 'next' })
    const started = buildTranscript([...start(), queued, ev('turn.completed', 't1'), ev('turn.started', 't2')])
    expect(users(started)[1]).not.toHaveProperty('state')
    const withdrawn = buildTranscript([...start(), queued, ev('turn.cancelled', 't2')])
    // Above the line of the turn still running.
    expect(withdrawn.slice(-3, -1).map((i) => (i.kind === 'line' ? i.text : i.kind))).toEqual(['user', 'Stopped'])
  })

})

// A conversation is read from its end (work 139), so the events may start
// anywhere. What they build is the end of what the whole log builds: only the
// item at the cut may differ, and the events before it add items above.
describe('a log read from its end', () => {
  const sa = (id: string, status: string) => ({ id, sessionId: 'cs_1', turnId: 'w2', callId: 'k2', name: 'Find', agentType: 'Explore', background: false, status, activity: null, toolCalls: 0, tokens: 0 })
  const log = (): ApiEvent[] => [
    ev('message.received', 'w1', { input: 'Why is it slow?', messageId: 'm1' }),
    ev('turn.started', 'w1'),
    ev('reasoning.completed', 'w1', { text: 'Look at CI.' }),
    ev('tool.started', 'w1', { callId: 'k1', title: 'Read ci.yml' }),
    ev('tool.completed', 'w1', { callId: 'k1' }),
    ev('message.completed', 'w1', { text: 'Looking.', blockId: 'b1' }),
    ev('message.received', 'w1', { input: 'Check the cache too', delivery: 'steered', messageId: 'm2' }),
    ev('turn.steered', 'w1', { messageSeq: seq }),
    ev('tool.started', 'w1', { callId: 'k1b', title: 'Read cache' }),
    ev('tool.failed', 'w1', { callId: 'k1b' }),
    ev('message.completed', 'w1', { text: 'The cache never hits.', blockId: 'b2' }),
    ev('turn.completed', 'w1'),
    ev('session.compacted', ''),
    ev('message.received', 'w2', { input: 'Who calls it?', messageId: 'm3' }),
    ev('turn.started', 'w2'),
    ev('tool.started', 'w2', { callId: 'k2', title: 'Task: Find' }),
    ev('subagent.started', 'w2', { subagent: sa('sa_9', 'running') }),
    ev('tool.started', 'w2', { callId: 'k3', parentCallId: 'k2', subagentId: 'sa_9', title: 'Grep' }),
    ev('tool.completed', 'w2', { callId: 'k3', parentCallId: 'k2', subagentId: 'sa_9' }),
    ev('subagent.ended', 'w2', { subagent: sa('sa_9', 'completed') }),
    ev('tool.completed', 'w2', { callId: 'k2' }),
    ev('message.completed', 'w2', { text: 'May I push?', blockId: 'b3' }),
    ev('ask.opened', 'w2', { ask: { id: 'a9', kind: 'question', status: 'open' } }),
    ev('ask.closed', 'w2', { ask: { id: 'a9', kind: 'question', status: 'answered', answer: 'yes' } }),
    ev('tool.started', 'w2', { callId: 'k4', title: 'Push' }),
    ev('tool.completed', 'w2', { callId: 'k4' }),
    ev('message.completed', 'w2', { text: 'Pushed.', blockId: 'b4' }),
    ev('turn.completed', 'w2'),
    ev('message.received', 'w3', { input: 'And the nightly?', messageId: 'm4' }),
    ev('turn.started', 'w3'),
    ev('tool.started', 'w3', { callId: 'k5', title: 'Run it' }),
    ev('turn.cancelled', 'w3'),
    ev('message.received', 'w4', { input: 'Again', delivery: 'queued', messageId: 'm5' }),
    ev('turn.started', 'w4'),
    ev('tool.started', 'w4', { callId: 'k6', title: 'Run it again' }),
    ev('tool.completed', 'w4', { callId: 'k6' }),
    ev('message.completed', 'w4', { text: 'Still going.', blockId: 'b5' }),
    ev('tool.started', 'w4', { callId: 'k7', title: 'Wait' }),
  ]
  const keys = (items: Item[]) => items.map((i) => i.key)

  it('cut at any event, it builds the end of the whole conversation', () => {
    const all = log()
    // Whole, and stopped at each event: a conversation is read while it runs too.
    for (let end = 1; end <= all.length; end++) {
      const whole = keys(buildTranscript(all.slice(0, end)))
      for (let cut = 0; cut < end; cut++) {
        const tail = keys(buildTranscript(all.slice(cut, end))).slice(1)
        expect(tail, `events ${cut} to ${end}`).toEqual(tail.length ? whole.slice(-tail.length) : [])
      }
    }
  })
})

// What it wrote on the way is the agent's to itself (design 028 5.4): never shown as said, never lost.
describe('a turn that ended with nothing to say', () => {
  const quiet = (turnId: string) => [
    ev('message.received', turnId, { input: 'The nightly ran', messageId: `m-${turnId}` }),
    ev('turn.started', turnId),
    ev('message.completed', turnId, { text: 'Reading the run.', blockId: `a-${turnId}` }),
    ev('tool.started', turnId, { callId: `k-${turnId}`, title: 'Read the run' }),
    ev('tool.completed', turnId, { callId: `k-${turnId}` }),
    ev('message.completed', turnId, { text: 'All green.', blockId: `b-${turnId}` }),
    ev('turn.completed', turnId, { silent: true }),
  ]

  it('read from its end, it only gains items above', () => {
    const all = [...quiet('q3'), ...quiet('q4')]
    const whole = buildTranscript(all).map((i) => i.key)
    for (let cut = 0; cut < all.length; cut++) {
      const tail = buildTranscript(all.slice(cut)).map((i) => i.key)
      expect(whole.slice(-tail.length), `from ${cut}`).toEqual(tail)
    }
  })
})

describe('refused turns of agents and the platform (work 207)', () => {
  const entry = (id: string, by: string, error: string) => ({ id, kind: 'turn', by, at: '2026-01-01T00:00:01Z', text: 'x', error, message: null })
  it('says each was not taken on, with the fix when it is credits, and nothing of one still waiting', () => {
    const waiting = { ...entry('tn_c', 'agent:cs_x', ''), error: null }
    const out = unsent([], [], [entry('tn_a', 'agent:cs_x', 'insufficient_credits'), entry('tn_b', 'platform', 'unavailable'), waiting], 'cs_t')
    expect(out).toEqual([
      expect.objectContaining({ kind: 'line', key: 'tn_a:refused', tone: 'error', fix: 'credits' }),
      expect.objectContaining({ kind: 'line', key: 'tn_b:refused', tone: 'error', fix: undefined, text: 'A message from OpenComputer was not taken on · the service is not reachable right now' }),
    ])
  })
})

describe('refused messages still to act on', () => {
  const at = (n: number) => new Date(n * 1000).toISOString()
  const refused = (id: string, n: number, by = 'user:usr_1') => ({ id, kind: 'turn', by, at: at(n), text: id, error: 'unavailable' })
  const said = (n: number, actor = 'usr_1'): ApiEvent =>
    ({ id: `m${n}`, seq: n, type: 'message.received', turnId: `t${n}`, sessionId: 'cs_1', createdAt: at(n), data: { input: 'hi' }, actor: { id: actor, name: null, via: 'app', client: null } })

  it('are the person’s own refusals since they last sent something, oldest first', () => {
    const inbox = [refused('b', 30), refused('a', 20), refused('old', 5), refused('theirs', 25, 'user:usr_2')]
    expect(refusedNow([said(10)], [], inbox, 'cs_1', 'usr_1').map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('are none once the person sent something later, or is sending it', () => {
    expect(refusedNow([said(40)], [], [refused('a', 20)], 'cs_1', 'usr_1')).toEqual([])
    expect(refusedNow([said(40, 'usr_2')], [], [refused('a', 20)], 'cs_1', 'usr_1')).toHaveLength(1)
    const sending = { key: 'k', kind: 'turn', sessionId: 'cs_1', turnId: 'tn', input: 'x', at: 50_000 } as const
    expect(refusedNow([], [sending], [refused('a', 20)], 'cs_1', 'usr_1')).toEqual([])
  })
})

// Threads an agent marked Done in one call: one Undo for them all, wherever it is pressed.
describe('threads marked done together', () => {
  const op = (threads: string[], undoneBy: string | null = null) => [{ id: 'op_1', at: 1000, by: 'agent:cs_1', name: 'work.done', args: { threads }, sessionId: null, undoneBy }] as unknown as OpRow[]
  const lines = (ops: OpRow[], sessionId: string) => opLines(ops, { sessionId }, { thread: (id) => `Title ${id}` }).map((i) => i.kind === 'line' && [i.text, i.undo])

  it('is said where it was done and in each of them, and nowhere else', () => {
    const two = op(['cs_2', 'cs_3'])
    expect(lines(two, 'cs_1')).toEqual([['Marked 2 threads done', 'op_1']])
    expect(lines(two, 'cs_2')).toEqual([['Marked done · with 1 other thread', 'op_1']])
    expect(lines(two, 'cs_4')).toEqual([])
    expect(lines(op(['cs_2']), 'cs_1')).toEqual([['Marked **Title cs_2** done', 'op_1']])
    expect(lines(op(['cs_2'], 'op_2'), 'cs_1')).toEqual([['Marked **Title cs_2** done', undefined]])
  })
})

// A message from the app carries only its author's id; the rows name them (work 221).
describe('who wrote a message', () => {
  const said = (actor: ApiEvent['actor']) => ({ ...ev('message.received', 't9', { input: 'Hi' }), actor })
  const authors = (items: Item[]) => items.flatMap((i) => (i.kind === 'user' ? [i.author] : []))
  const names = new Map([['usr_sam', 'Sam']])

  it('names a teammate the rows know, not the reader', () => {
    const app = (id: string) => said({ id, name: null, via: 'api', client: null })
    expect(authors(buildTranscript([app('usr_sam'), app('usr_me'), app('usr_who')], 'usr_me', null, undefined, names))).toEqual(['Sam', null, null])
  })

  it('keeps the name the event carries', () => {
    expect(authors(buildTranscript([said({ id: 'usr_sam', name: 'Sam S', via: 'slack', client: null })], 'usr_me', null, undefined, names))).toEqual(['Sam S'])
  })
})
