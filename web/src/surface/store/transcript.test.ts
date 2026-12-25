import { describe, expect, it } from 'vitest'
import type { ApiEvent } from '@opencomputer/sdk/computer'
import { buildTranscript, unsent, type Item } from './transcript'

// The settled pattern: every message stays in view; the steps and thinking of
// a turn are one line, last while it runs and above its answer once it ended.

let seq = 0
const ev = (type: string, turnId: string, data: Record<string, unknown> = {}): ApiEvent =>
  ({ id: `ev${++seq}`, seq, type, turnId, sessionId: 'cs_1', createdAt: new Date(seq * 1000).toISOString(), data, actor: null })

type Work = Extract<Item, { kind: 'work' }>
const works = (items: Item[]) => items.filter((i): i is Work => i.kind === 'work')

describe('work', () => {
  const running = () => [
    ev('message.received', 't1', { input: 'Fix it' }),
    ev('turn.started', 't1'),
    ev('reasoning.completed', 't1', { text: 'Read the handler first.', durationMs: 1200 }),
    ev('tool.started', 't1', { callId: 'c1', title: 'Read a file' }),
    ev('tool.completed', 't1', { callId: 'c1' }),
    ev('message.completed', 't1', { text: 'Found it.' }),
    ev('tool.started', 't1', { callId: 'c2', title: 'Edit a file' }),
  ]

  const kinds = (items: Item[]) => items.map((i) => i.kind)
  const ended = () => [...running(), ev('message.completed', 't1', { text: 'Fixed.' }), ev('turn.completed', 't1')]

  it('a running turn has one line, last, with all it did; its messages come in above it and stay', () => {
    const all = running()
    expect(kinds(buildTranscript(all.slice(0, -1)))).toEqual(['user', 'agent', 'work'])
    const items = buildTranscript([...all, ev('message.completed', 't1', { text: 'Editing now.' })])
    expect(kinds(items)).toEqual(['user', 'agent', 'agent', 'work'])
    expect(items.flatMap((i) => (i.kind === 'agent' ? [i.text] : []))).toEqual(['Found it.', 'Editing now.'])
    const [w] = works(items)
    expect(w).toMatchObject({ settled: false, whole: true, ms: null, since: all[1].createdAt })
    expect(w.entries.map((en) => en.kind)).toEqual(['thinking', 'step', 'said', 'step'])
  })

  it('an ended turn has its line above its answer, under the same key, with how long it all took', () => {
    const items = buildTranscript(ended())
    expect(kinds(items)).toEqual(['user', 'agent', 'work', 'agent'])
    expect(items[3]).toMatchObject({ text: 'Fixed.' })
    const [w] = works(items)
    expect(w).toMatchObject({ key: works(buildTranscript(running()))[0].key, settled: true, ms: 7000 })
    // In order, the message between them told apart, and nothing left running.
    expect(w.entries).toMatchObject([
      { kind: 'thinking', text: 'Read the handler first.' },
      { kind: 'step', title: 'Read a file', status: 'done' },
      { kind: 'said', text: 'Found it.' },
      { kind: 'step', title: 'Edit a file', status: 'done' },
    ])
  })

  it('a failed step stays failed in the line', () => {
    const items = buildTranscript([...running(), ev('tool.failed', 't1', { callId: 'c2' }), ev('message.completed', 't1', { text: 'No.' }), ev('turn.completed', 't1')])
    expect(works(items)[0].entries.slice(-1)[0]).toMatchObject({ kind: 'step', status: 'failed' })
  })

  it('the reply being written is a message from its first token, and keeps its key when complete', () => {
    const base = running().slice(0, 5)
    const streaming = buildTranscript(base, undefined, { turnId: 't1', blockId: 'b9', type: 'text', text: 'The cause' })
    expect(kinds(streaming)).toEqual(['user', 'agent', 'work'])
    expect(streaming[1]).toMatchObject({ key: 'b9', text: 'The cause', streaming: true })
    const done = buildTranscript([...base, ev('message.completed', 't1', { blockId: 'b9', text: 'The cause is X.' })])
    expect(done.map((i) => i.key)).toEqual(streaming.map((i) => i.key))
    expect(done[1]).not.toHaveProperty('streaming', true)
  })

  it('a running turn has its line from the start; one that only talked drops it', () => {
    const started = [ev('message.received', 't8', { input: 'Hi' }), ev('turn.started', 't8')]
    expect(kinds(buildTranscript(started))).toEqual(['user', 'work'])
    const over = [ev('message.completed', 't8', { text: 'Hello.' }), ev('turn.completed', 't8')]
    expect(kinds(buildTranscript([...started, ...over]))).toEqual(['user', 'agent'])
    // Thinking the model hid says nothing, nor does keeping the thread's summary (work 189).
    const hidden = ev('reasoning.completed', 't8', { text: '', durationMs: 900 })
    const page = ev('tool.started', 't8', { callId: 'p1', toolName: 'mcp__calvin__page_edit' })
    expect(kinds(buildTranscript([...started, hidden, over[0], page, over[1]]))).toEqual(['user', 'agent'])
    // Thinking that can be read is kept.
    const thought = ev('reasoning.completed', 't8', { text: 'They said hi.', durationMs: 900 })
    expect(kinds(buildTranscript([...started, thought, ...over]))).toEqual(['user', 'work', 'agent'])
  })

  it('steps after the answer go into the line above it: the answer stays last', () => {
    const items = buildTranscript([
      ...running().slice(0, 5),
      ev('message.completed', 't1', { text: 'Here is the fix.' }),
      ev('tool.started', 't1', { callId: 'c9', title: 'Mark ready' }),
      ev('tool.completed', 't1', { callId: 'c9' }),
      ev('turn.completed', 't1'),
    ])
    expect(kinds(items)).toEqual(['user', 'work', 'agent'])
    expect(works(items)[0].entries.slice(-1)[0]).toMatchObject({ title: 'Mark ready' })
  })

  it('a stopped or failed turn has its line where it ended, above the word on why', () => {
    for (const [type, data] of [['turn.cancelled', {}], ['turn.failed', { error: { message: 'Out of memory' } }]] as const) {
      const items = buildTranscript([...running(), ev(type, 't1', data)])
      expect(kinds(items)).toEqual(['user', 'agent', 'work', 'line'])
      expect(works(items)[0].settled).toBe(true)
    }
  })

  it('what it asks the person stays last while it waits, and the wait is not work', () => {
    const asked = [...running(), ev('message.completed', 't1', { text: 'I need to push.' }), ev('ask.opened', 't1', { ask: { id: 'a1', turnId: 't1', kind: 'question', status: 'open' } })]
    const waiting = buildTranscript(asked)
    expect(kinds(waiting)).toEqual(['user', 'agent', 'agent', 'work', 'ask'])
    expect(works(waiting)[0]).toMatchObject({ settled: true, ms: 7000 })
    seq += 3600
    const answered = [...asked, ev('ask.closed', 't1', { ask: { id: 'a1', turnId: 't1', kind: 'question', status: 'answered' } })]
    const on = buildTranscript(answered)
    expect(kinds(on)).toEqual(['user', 'agent', 'agent', 'ask', 'work'])
    expect(works(on)[0].settled).toBe(false)
    const items = buildTranscript([...answered, ev('tool.started', 't1', { callId: 'c3', title: 'Push' }), ev('message.completed', 't1', { text: 'Pushed.' }), ev('turn.completed', 't1')])
    expect(kinds(items)).toEqual(['user', 'agent', 'agent', 'ask', 'work', 'agent'])
    // Seven seconds before it asked, three after the answer; not the hour between.
    expect(works(items)[0].ms).toBe(10000)
  })

  it('a turn whose start is not read says so, and takes its time from its end', () => {
    const tail = ended().slice(5)
    expect(works(buildTranscript(tail.slice(0, -1)))[0]).toMatchObject({ settled: false, whole: false, since: null })
    const over = ev('turn.completed', 't1', { durationMs: 441000 })
    expect(works(buildTranscript([...tail.slice(0, -1), over]))[0]).toMatchObject({ settled: true, whole: false, ms: 441000 })
  })

  it('a line is in the order of time among the items around it', () => {
    const at = buildTranscript(ended()).map((i) => i.at)
    expect([...at].sort()).toEqual(at)
  })

  it('a turn with only an answer has no work line', () => {
    const items = buildTranscript([ev('message.received', 't9', { input: 'Hi' }), ev('message.completed', 't9', { text: 'Hello.' }), ev('turn.completed', 't9')])
    expect(items.map((i) => i.kind)).toEqual(['user', 'agent'])
  })

  it('a message steered into the running turn keeps its own key', () => {
    const items = buildTranscript([
      ev('message.received', 't1', { input: 'Fix it' }),
      ev('message.received', 't1', { input: 'Use pnpm', delivery: 'steered', messageId: 'tn_2' }),
    ])
    expect(items.map((i) => i.key)).toEqual(['t1', 'tn_2'])
  })

  it('the next turn starts its own', () => {
    const next = () => ev('tool.started', 't2', { callId: 'c3', title: 'Run tests' })
    expect(works(buildTranscript([...running(), ev('turn.cancelled', 't1'), next()])).map((w) => w.settled)).toEqual([true, false])
    // Even after one that never said it ended.
    expect(works(buildTranscript([...running(), next()])).map((w) => w.settled)).toEqual([true, false])
  })

  it('a subagent’s thinking is not shown', () => {
    const items = buildTranscript([
      ev('reasoning.completed', 't1', { blockId: 'b2', text: 'inner', parentCallId: 'c1', durationMs: 10, redacted: false }),
    ])
    expect(items).toEqual([])
  })
})

describe('notes', () => {
  it('a compaction is not drawn: Inspect has it', () => {
    expect(buildTranscript([ev('session.compacted', 't1', { beforeTokens: 1000, afterTokens: null, auto: true })])).toEqual([])
  })
})

describe('subagents', () => {
  const sa = (status: string, more: Record<string, unknown> = {}) => ({
    id: 'sa_1', sessionId: 'cs_1', turnId: 't1', callId: 'c1', name: 'Find the callers', agentType: 'Explore', background: false,
    status, activity: null, toolCalls: 0, tokens: 0, createdAt: '', endedAt: null, durationMs: null, result: null, resultTruncated: false, error: null, stoppedBy: null,
    ...more,
  })
  const launched = () => [
    ev('message.received', 't1', { input: 'Who calls it?' }),
    ev('turn.started', 't1'),
    ev('tool.started', 't1', { callId: 'c1', title: 'Task: Find the callers' }),
    ev('subagent.started', 't1', { subagent: sa('running') }),
    ev('tool.started', 't1', { callId: 'c2', parentCallId: 'c1', subagentId: 'sa_1', title: 'Grep handler' }),
    ev('tool.completed', 't1', { callId: 'c2', parentCallId: 'c1', subagentId: 'sa_1' }),
    ev('tool.started', 't1', { callId: 'c3', parentCallId: 'c1', subagentId: 'sa_1', title: 'Read a file' }),
  ]
  type Group = Extract<Item, { kind: 'subagents' }>
  const groups = (items: Item[]) => items.filter((i): i is Group => i.kind === 'subagents')
  const subOf = (items: Item[]) => groups(items)[0].subs[0]

  it('a running subagent is a row of its own group, with its steps and what it is doing now', () => {
    const items = buildTranscript(launched())
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'work'])
    const s = subOf(items)
    expect(s.steps.map((x) => [x.title, x.status])).toEqual([['Grep handler', 'done'], ['Read a file', 'running']])
    expect(s.activity).toBe('Read a file')
    expect(s.sub.toolCalls).toBe(2)
    // Its steps are not the turn's, and its launch is its row.
    expect(works(items)[0].entries).toEqual([])
  })

  it('an ended subagent keeps its place, takes its final state and stops showing activity', () => {
    const items = buildTranscript([
      ...launched(),
      ev('subagent.ended', 't1', { subagent: sa('completed', { toolCalls: 5, tokens: 1200, durationMs: 4000, result: 'Two callers.' }) }),
      ev('tool.completed', 't1', { callId: 'c1' }),
      ev('message.completed', 't1', { text: 'Two callers.' }),
      ev('turn.completed', 't1'),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'work', 'agent'])
    const s = subOf(items)
    expect([s.sub.status, s.sub.toolCalls, s.sub.result, s.activity]).toEqual(['completed', 5, 'Two callers.', null])
    expect(s.steps.every((x) => x.status === 'done')).toBe(true)
  })

  // Work 148.
  const another = (n: number, more: Record<string, unknown> = {}) =>
    sa('running', { id: `sa_${n}`, callId: `c${n}0`, name: `Sub ${n}`, ...more })
  const launch = (n: number) => [
    ev('reasoning.completed', 't1', { text: `Now sub ${n}.`, durationMs: 800 }),
    ev('tool.started', 't1', { callId: `c${n}0`, title: `Agent: Sub ${n}` }),
    ev('subagent.started', 't1', { subagent: another(n) }),
    ev('tool.completed', 't1', { callId: `c${n}0` }),
  ]

  it('subagents with nothing drawn between them are one group; what the parent did between is in its line', () => {
    const items = buildTranscript([
      ...launched(),
      ...launch(2),
      ev('tool.started', 't1', { callId: 'c9', title: 'Read a file' }),
      ev('tool.completed', 't1', { callId: 'c9' }),
      ...launch(3),
      ev('turn.completed', 't1'),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'work'])
    const [g] = groups(items)
    expect(g.key).toBe('sa-sa_1')
    expect(g.subs.map((r) => r.sub.name)).toEqual(['Find the callers', 'Sub 2', 'Sub 3'])
    // The launches are the rows, so not steps too.
    expect(works(items)[0].entries.map((en) => en.kind)).toEqual(['thinking', 'step', 'thinking'])
  })

  it('a message between two subagents ends the group', () => {
    const items = buildTranscript([...launched(), ev('message.completed', 't1', { text: 'One more.' }), ...launch(2)])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'agent', 'subagents', 'work'])
  })
})

// Files on a person's message (work 126): what the event says, kept as is; a
// message of files alone is still a message; one still being sent shows its uploads.
describe('attachments', () => {
  const files = [{ id: 'at_1', name: 'shot.png', mimetype: 'image/png', bytes: 10 }]

  it('are on the user item, by the same array', () => {
    const events = [ev('message.received', 't1', { input: 'look', attachments: files })]
    const [item] = buildTranscript(events)
    expect(item).toMatchObject({ kind: 'user', text: 'look' })
    expect((item as Extract<Item, { kind: 'user' }>).attachments).toBe(files)
  })

  it('make a message without text', () => {
    const items = buildTranscript([ev('message.received', 't1', { input: '', attachments: files })])
    expect(items).toMatchObject([{ kind: 'user', text: '', attachments: files }])
    expect(buildTranscript([ev('message.received', 't2', { input: '' })])).toEqual([])
  })

  it('say why the host refused a message, in its words or the code\'s', () => {
    const entry = { id: 'tn_1', kind: 'turn', by: 'usr_1', at: '2026-12-06T00:00:00Z', text: 'hi', error: 'unavailable' }
    const told = unsent([], [], [{ ...entry, message: 'The agent could not be started: no runner came' }], 'cs_1')
    expect(told).toMatchObject([{ kind: 'user', state: 'failed', reason: 'The agent could not be started: no runner came' }])
    expect(unsent([], [], [entry], 'cs_1')).toMatchObject([{ state: 'failed', reason: 'the service is not reachable right now' }])
    expect(unsent([], [], [{ ...entry, error: 'odd_code', message: null }], 'cs_1')).toMatchObject([{ reason: 'odd_code' }])
  })

  it('say under a message already shown that it was refused for credits, with the ways out', () => {
    const entry = { id: 'tn_1', kind: 'turn', by: 'usr_1', at: '2026-12-06T00:00:00Z', text: 'u up', error: 'insufficient_credits', message: "You've used this month's Pro credits." }
    expect(unsent([], [], [entry], 'cs_1')).toMatchObject([{ kind: 'user', state: 'failed', fix: 'credits' }])
    const shown = [{ ...ev('message.received', 'tn_1', { input: 'u up' }), turnId: 'tn_1' }]
    expect(unsent(shown, [], [entry], 'cs_1')).toEqual([
      { kind: 'line', key: 'tn_1:refused', text: "Not taken on · You've used this month's Pro credits.", tone: 'error', at: entry.at, fix: 'credits' },
    ])
    expect(unsent(shown, [], [{ ...entry, error: null, message: null }], 'cs_1')).toEqual([])
  })

  it('say a refused model key plainly, with a way to the connected keys', () => {
    const items = buildTranscript([ev('message.received', 't1', { input: 'yo' }), ev('turn.failed', 't1', { error: { code: 'model_rejected', message: 'the turn ended: authentication_failed' } })])
    expect(items[items.length - 1]).toMatchObject({ kind: 'line', tone: 'error', fix: 'keys', text: 'The model provider refused the key this turn ran on.' })
  })

  it('show how far their uploads are while the message is pending', () => {
    const pending = [{ key: 'k', kind: 'turn' as const, sessionId: 'cs_1', turnId: 'tn_9', input: 'x', attachments: ['at_1', 'at_lost'], at: 0 }]
    const held = [{ id: 'at_1', sessionId: 'cs_1', name: 'shot.png', mimetype: 'image/png', bytes: 10, state: 'uploading' as const, progress: 0.5 }]
    const [item] = unsent([], pending, [], 'cs_1', held)
    expect(item).toMatchObject({
      kind: 'user',
      state: 'sending',
      attachments: [
        { id: 'at_1', name: 'shot.png', progress: 0.5, upload: 'uploading' },
        { id: 'at_lost', name: 'file' },
      ],
    })
  })
})

// The person's messages the agent has not read yet (work 134).
describe('delivery', () => {
  type User = Extract<Item, { kind: 'user' }>
  const users = (items: Item[]) => items.filter((i): i is User => i.kind === 'user')
  const start = () => [ev('message.received', 't1', { input: 'Fix it' }), ev('turn.started', 't1')]
  const steer = (input: string, turnId = 't1') => ev('message.received', turnId, { input, delivery: 'steered' })

  it('a steer waits last, behind the step running longest', () => {
    const items = buildTranscript([
      ...start(),
      ev('tool.started', 't1', { callId: 'c1', title: 'Run tests' }),
      ev('tool.started', 't1', { callId: 'c2', title: 'Read a file' }),
      steer('Use pnpm'),
      ev('message.completed', 't1', { text: 'Looking.' }),
    ])
    const last = items[items.length - 1]
    expect(last).toMatchObject({ kind: 'user', text: 'Use pnpm', state: 'waiting', behind: { title: 'Run tests' } })
  })

  it('a steer with no step running waits on nothing', () => {
    const items = buildTranscript([...start(), steer('Use pnpm')])
    expect(items[items.length - 1]).toMatchObject({ state: 'waiting' })
    expect(items[items.length - 1]).not.toHaveProperty('behind')
  })

  it('a steer is drawn where the agent read it, above the turn’s one line', () => {
    const s = steer('Use pnpm')
    const before = [...start(), ev('tool.started', 't1', { callId: 'c1', title: 'Run tests' }), s, ev('tool.completed', 't1', { callId: 'c1' })]
    const read = ev('turn.steered', 't1', { messageSeq: s.seq })
    const items = buildTranscript([...before, read, ev('tool.started', 't1', { callId: 'c2', title: 'Install' })])
    expect(items.map((i) => i.kind)).toEqual(['user', 'user', 'work'])
    expect(users(items)[1]).toMatchObject({ text: 'Use pnpm', at: read.createdAt })
    expect(users(items)[1]).not.toHaveProperty('state')
  })

  it('of two steers, the one read moves and the other still waits, in order', () => {
    const a = steer('First')
    const items = buildTranscript([...start(), a, steer('Second'), ev('turn.steered', 't1', { messageSeq: a.seq })])
    expect(users(items).map((u) => [u.text, u.state])).toEqual([
      ['Fix it', undefined],
      ['First', undefined],
      ['Second', 'waiting'],
    ])
  })

  it('a steer to a turn that has ended is drawn in place', () => {
    const items = buildTranscript([...start(), ev('turn.completed', 't1'), steer('Late')])
    expect(users(items)[1]).toMatchObject({ text: 'Late' })
    expect(users(items)[1]).not.toHaveProperty('state')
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

  it('a stopped turn says Stopped, then the steers it did not take', () => {
    const items = buildTranscript([...start(), steer('Use pnpm'), ev('turn.cancelled', 't1')])
    expect(items.slice(-2).map((i) => (i.kind === 'line' ? i.text : i.kind))).toEqual(['Stopped', 'user'])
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

  it('a turn.steered for an unknown message changes nothing; a track agent’s note never waits', () => {
    const items = buildTranscript([...start(), steer('Use pnpm'), ev('turn.steered', 't1', { messageSeq: 999 })])
    expect(items[items.length - 1]).toMatchObject({ state: 'waiting' })
    const note = { ...steer('From the track'), actor: { id: 'agent', name: null, via: 'agent', client: null } } as ApiEvent
    expect(buildTranscript([...start(), note]).slice(-2)[0]).toMatchObject({ kind: 'line', text: 'From the track' })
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

  it('a subagent or an ask whose start is before the cut waits for it', () => {
    const all = log()
    const from = (type: string) => buildTranscript(all.slice(all.findIndex((e) => e.type === type)))
    expect(from('subagent.ended').some((i) => i.kind === 'subagents')).toBe(false)
    expect(from('ask.closed').some((i) => i.kind === 'ask')).toBe(false)
  })
})

describe('a file the agent sent (design 022 5.1)', () => {
  const shared = (more: Record<string, unknown> = {}) => ({
    attachment: { id: 'at_chart', name: 'chart.png', mimetype: 'image/png', bytes: 2048, external: null },
    caption: 'The chart.', title: null, alt: 'a chart', callId: 'c9', subagentId: null,
    ...more,
  })

  it('is drawn where it was sent', () => {
    const items = buildTranscript([
      ev('message.received', 'tf', { input: 'draw it' }),
      ev('turn.started', 'tf'),
      ev('tool.started', 'tf', { callId: 'c8', title: 'Run the script' }),
      ev('tool.completed', 'tf', { callId: 'c8' }),
      ev('tool.started', 'tf', { callId: 'c9', title: 'send_file' }),
      ev('attachment.shared', 'tf', shared()),
      ev('tool.completed', 'tf', { callId: 'c9' }),
      ev('message.completed', 'tf', { blockId: 'b1', text: 'Here it is.' }),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'file', 'agent', 'work'])
    const file = items.find((i) => i.kind === 'file')!
    expect(file).toMatchObject({ key: 'fl-at_chart', run: null, file: { caption: 'The chart.', alt: 'a chart' } })
  })

  it('names the subagent that sent it, and skips one without an id', () => {
    const sub = { id: 'sa_9', sessionId: 'cs_1', turnId: 'tg', callId: 'k9', name: 'Render', agentType: 'general', background: false, status: 'running', activity: null, toolCalls: 0, tokens: 0 }
    const items = buildTranscript([
      ev('turn.started', 'tg'),
      ev('subagent.started', 'tg', { subagent: sub }),
      ev('attachment.shared', 'tg', shared({ subagentId: 'sa_9' })),
      ev('attachment.shared', 'tg', shared({ attachment: { name: 'x' } })),
    ])
    const files = items.filter((i) => i.kind === 'file')
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ run: 'Render' })
  })
})
