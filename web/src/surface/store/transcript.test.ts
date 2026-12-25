import { describe, expect, it } from 'vitest'
import type { ApiEvent } from '@opencomputer/sdk/computer'
import { buildTranscript, unsent, type Item } from './transcript'

// The settled pattern: every message stays in view; the steps and thinking
// between messages are one line per run.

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

  it('a running turn keeps its message in view', () => {
    const items = buildTranscript(running().slice(0, -1))
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'agent'])
    expect(items[2]).toMatchObject({ text: 'Found it.' })
  })

  it('a message settles the work before it; the agent’s next step starts a new line after it', () => {
    const items = buildTranscript(running())
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'agent', 'work'])
    expect(items[2]).toMatchObject({ text: 'Found it.' })
    const [before, after] = works(items)
    expect(before).toMatchObject({ settled: true, ms: 4000 })
    expect(before.entries.map((en) => en.kind)).toEqual(['thinking', 'step'])
    expect(after.settled).toBe(false)
    expect(after.entries.map((en) => en.kind)).toEqual(['step'])
  })

  it('a new message does not hide the one before it under the work', () => {
    const items = buildTranscript([...running(), ev('message.completed', 't1', { text: 'Editing now.' })])
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'agent', 'work', 'agent'])
    expect(items.filter((i) => i.kind === 'agent').map((i) => i.text)).toEqual(['Found it.', 'Editing now.'])
  })

  it('what the agent says before its first step stays above that step', () => {
    const items = buildTranscript([
      ev('message.received', 't3', { input: 'Fix it' }),
      ev('turn.started', 't3'),
      ev('message.completed', 't3', { text: 'Looking at the handler.' }),
      ev('tool.started', 't3', { callId: 'c1', title: 'Read a file' }),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'agent', 'work'])
  })

  it('the reply being written is the answer from its first token, and keeps its key when complete', () => {
    const base = running().slice(0, 5)
    const open = { turnId: 't1', blockId: 'b9', type: 'text', text: 'The cause' }
    const streaming = buildTranscript(base, undefined, open)
    expect(streaming.map((i) => i.kind)).toEqual(['user', 'work', 'agent'])
    expect(streaming[2]).toMatchObject({ key: 'b9', text: 'The cause', streaming: true })
    const done = buildTranscript([...base, ev('message.completed', 't1', { blockId: 'b9', text: 'The cause is X.' })], undefined, null)
    expect(done[2]).toMatchObject({ key: 'b9', text: 'The cause is X.' })
    expect(done[2]).not.toHaveProperty('streaming', true)
    // The work line keeps its key too.
    expect(done[1].key).toBe(streaming[1].key)
  })

  it('a running turn reserves its work line from the start; an ended turn without work drops it', () => {
    const started = [ev('message.received', 't8', { input: 'Hi' }), ev('turn.started', 't8')]
    expect(buildTranscript(started).map((i) => i.kind)).toEqual(['user', 'work'])
    const ended = buildTranscript([...started, ev('message.completed', 't8', { text: 'Hello.' }), ev('turn.completed', 't8')])
    expect(ended.map((i) => i.kind)).toEqual(['user', 'agent'])
  })

  it('an ended turn keeps every message in view, with its work in a line before each', () => {
    const items = buildTranscript([...running(), ev('message.completed', 't1', { text: 'Fixed.' }), ev('turn.completed', 't1')])
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'agent', 'work', 'agent'])
    const [first, second] = works(items)
    expect(first.entries.map((en) => [en.kind, en.kind === 'step' ? en.status : en.text])).toEqual([
      ['thinking', 'Read the handler first.'],
      ['step', 'done'],
    ])
    expect(second).toMatchObject({ settled: true, entries: [{ kind: 'step', status: 'done' }] })
    // From turn.started to the first message, then from the step to the answer.
    expect([first.ms, second.ms]).toEqual([4000, 1000])
    expect(items[4]).toMatchObject({ kind: 'agent', text: 'Fixed.' })
  })

  it('an answer followed only by steps stays in view', () => {
    const items = buildTranscript([
      ...running().slice(0, 5),
      ev('message.completed', 't1', { text: 'Here is the fix.' }),
      ev('tool.started', 't1', { callId: 'c9', title: 'Mark ready' }),
      ev('tool.completed', 't1', { callId: 'c9' }),
      ev('turn.completed', 't1'),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'agent', 'work'])
    expect(items[2]).toMatchObject({ text: 'Here is the fix.' })
  })

  it('what the agent said before it asked stays beside the ask', () => {
    const items = buildTranscript([
      ...running(),
      ev('message.completed', 't1', { text: 'I need to push.' }),
      ev('ask.opened', 't1', { ask: { id: 'a1', kind: 'question' } }),
      ev('tool.started', 't1', { callId: 'c3', title: 'Push' }),
      ev('message.completed', 't1', { text: 'Pushed.' }),
      ev('turn.completed', 't1'),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'agent', 'work', 'agent', 'ask', 'work', 'agent'])
    expect(items[4]).toMatchObject({ text: 'I need to push.' })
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
    const items = buildTranscript([...running(), ev('turn.cancelled', 't1'), ev('tool.started', 't2', { callId: 'c3', title: 'Run tests' })])
    expect(works(items).map((w) => w.settled)).toEqual([true, true, false])
  })

  it('a subagent’s thinking is not shown', () => {
    const items = buildTranscript([
      ev('reasoning.completed', 't1', { blockId: 'b2', text: 'inner', parentCallId: 'c1', durationMs: 10, redacted: false }),
    ])
    expect(items).toEqual([])
  })
})

describe('notes', () => {
  it('a compaction is a muted line', () => {
    const items = buildTranscript([ev('session.compacted', 't1', { beforeTokens: 1000, afterTokens: null, auto: true })])
    expect(items).toMatchObject([{ kind: 'line', text: 'Context compacted', tone: 'muted' }])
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
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents'])
    const s = subOf(items)
    expect(s.steps.map((x) => [x.title, x.status])).toEqual([['Grep handler', 'done'], ['Read a file', 'running']])
    expect(s.activity).toBe('Read a file')
    expect(s.sub.toolCalls).toBe(2)
    // Its steps are not the turn's, and its launch is its row: the turn's line, which only launched it, is not drawn.
    expect(works(items)).toEqual([])
  })

  it('an ended subagent keeps its place, takes its final state and stops showing activity', () => {
    const items = buildTranscript([
      ...launched(),
      ev('subagent.ended', 't1', { subagent: sa('completed', { toolCalls: 5, tokens: 1200, durationMs: 4000, result: 'Two callers.' }) }),
      ev('tool.completed', 't1', { callId: 'c1' }),
      ev('message.completed', 't1', { text: 'Two callers.' }),
      ev('turn.completed', 't1'),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'agent'])
    const s = subOf(items)
    expect([s.sub.status, s.sub.toolCalls, s.sub.result, s.activity]).toEqual(['completed', 5, 'Two callers.', null])
    expect(s.steps.every((x) => x.status === 'done')).toBe(true)
  })

  // Work 148: the parent thinking and launching the next is not a line of its own.
  const another = (n: number, more: Record<string, unknown> = {}) =>
    sa('running', { id: `sa_${n}`, callId: `c${n}0`, name: `Sub ${n}`, ...more })
  const launch = (n: number) => [
    ev('reasoning.completed', 't1', { text: `Now sub ${n}.`, durationMs: 800 }),
    ev('tool.started', 't1', { callId: `c${n}0`, title: `Agent: Sub ${n}` }),
    ev('subagent.started', 't1', { subagent: another(n) }),
    ev('tool.completed', 't1', { callId: `c${n}0` }),
  ]

  it('subagents launched one after another are one group, with no work line between them', () => {
    const items = buildTranscript([...launched(), ...launch(2), ...launch(3), ev('turn.completed', 't1')])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents'])
    const [g] = groups(items)
    expect(g.key).toBe('sa-sa_1')
    expect(g.subs.map((r) => r.sub.name)).toEqual(['Find the callers', 'Sub 2', 'Sub 3'])
    // The thinking that led to each launch goes with it; the launch is the row.
    expect(g.subs[1].before).toMatchObject([{ kind: 'thinking', text: 'Now sub 2.' }])
    expect(g.subs[0].before).toEqual([])
  })

  it('other parent work between two subagents ends the group and keeps its line', () => {
    const items = buildTranscript([
      ...launched(),
      ev('tool.started', 't1', { callId: 'c9', title: 'Read a file' }),
      ev('tool.completed', 't1', { callId: 'c9' }),
      ...launch(2),
      ev('turn.completed', 't1'),
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'work', 'subagents'])
    const between = works(items)[0]
    expect(between.entries.map((en) => en.kind)).toEqual(['step', 'thinking'])
  })

  it('a message between two subagents ends the group', () => {
    const items = buildTranscript([...launched(), ev('message.completed', 't1', { text: 'One more.' }), ...launch(2)])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'agent', 'work', 'subagents'])
  })

  it('a line that only launched is not drawn; one that did more keeps the rest', () => {
    const only = buildTranscript([ev('turn.started', 't1'), ...launch(2), ev('turn.completed', 't1')])
    expect(only.map((i) => i.kind)).toEqual(['work', 'subagents'])
    expect(works(only)[0].entries.map((en) => en.kind)).toEqual(['thinking'])
    const bare = buildTranscript([
      ev('turn.started', 't1'),
      ev('tool.started', 't1', { callId: 'c20', title: 'Agent: Sub 2' }),
      ev('subagent.started', 't1', { subagent: another(2) }),
      ev('turn.completed', 't1'),
    ])
    expect(bare.map((i) => i.kind)).toEqual(['subagents'])
  })

  it('the parent working on after the last subagent keeps its line', () => {
    const items = buildTranscript([...launched(), ...launch(2), ev('reasoning.completed', 't1', { text: 'Wait for them.', durationMs: 500 })])
    expect(items.map((i) => i.kind)).toEqual(['user', 'subagents', 'work'])
    expect(groups(items)[0].subs).toHaveLength(2)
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

  it('a steer is drawn where the agent read it, and the next step starts a new work line', () => {
    const s = steer('Use pnpm')
    const before = [...start(), ev('tool.started', 't1', { callId: 'c1', title: 'Run tests' }), s, ev('tool.completed', 't1', { callId: 'c1' })]
    const read = ev('turn.steered', 't1', { messageSeq: s.seq })
    const items = buildTranscript([...before, read, ev('tool.started', 't1', { callId: 'c2', title: 'Install' })])
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'user', 'work'])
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
    expect(withdrawn.slice(-2).map((i) => (i.kind === 'line' ? i.text : i.kind))).toEqual(['user', 'Stopped'])
  })

  it('a turn.steered for an unknown message changes nothing; a track agent’s note never waits', () => {
    const items = buildTranscript([...start(), steer('Use pnpm'), ev('turn.steered', 't1', { messageSeq: 999 })])
    expect(items[items.length - 1]).toMatchObject({ state: 'waiting' })
    const note = { ...steer('From the track'), actor: { id: 'agent', name: null, via: 'agent', client: null } } as ApiEvent
    expect(buildTranscript([...start(), note]).slice(-1)[0]).toMatchObject({ kind: 'line', text: 'From the track' })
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
    ev('ask.opened', 'w2', { ask: { id: 'a9', kind: 'question' } }),
    ev('ask.closed', 'w2', { ask: { id: 'a9', kind: 'question', answer: 'yes' } }),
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

  it('is drawn where it was sent, between the work before and after it', () => {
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
    expect(items.map((i) => i.kind)).toEqual(['user', 'work', 'file', 'agent'])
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
