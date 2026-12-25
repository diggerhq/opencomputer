import { describe, expect, it } from 'vitest'
import type { ApiEvent, ProposalRow, ResultRow, SessionRow } from '@opencomputer/sdk/computer'
import { nextStep, summaryBehind, summaryWaits } from './next-step'
import type { ThreadView } from './views'

const AT = '2026-12-25T10:00:00.000Z'
const session = (over: Partial<SessionRow> = {}) =>
  ({ id: 'cs_1', inbox: [], page: { summary: 'Where it stands', at: AT, replies: [], hiddenAt: null }, ...over }) as SessionRow
const said = (createdAt: string, actor: ApiEvent['actor'] = { id: 'usr_1' } as ApiEvent['actor']) =>
  ({ type: 'message.received', createdAt, actor, data: { input: 'hi' } }) as unknown as ApiEvent
const LATER = '2026-12-25T10:05:00.000Z'

describe('nextStep', () => {
  const page = (over = {}) => ({ summary: 'Where it stands', at: AT, replies: ['Ship it'], hiddenAt: null, ...over })
  const thread = (over: Partial<ThreadView> = {}) =>
    ({ needs: [], proposals: [], results: [], done: false, ask: null, session: session({ status: 'idle', page: page() }), ...over }) as unknown as ThreadView
  const proposal = (type: string) => ({ id: `prp_${type}`, type }) as unknown as ProposalRow
  const pull = { id: 'res_1', type: 'pr', state: 'open', createdAt: AT, pull: {} } as unknown as ResultRow

  it('leaves a proposed Done to the line under the box, and offers no replies with it', () => {
    expect(nextStep(thread())?.kind).toBe('replies')
    expect(nextStep(thread({ proposals: [proposal('done')] }))).toBeNull()
  })

  it('still offers the merge of a finished thread, also after a dismissed question', () => {
    const over = { proposals: [proposal('done')], results: [pull] }
    expect(nextStep(thread(over))).toEqual({ kind: 'merge', pull })
    const put = session({ status: 'idle', page: page({ hiddenAt: LATER }) })
    expect(nextStep(thread({ ...over, session: put }))).toEqual({ kind: 'merge', pull })
    expect(nextStep(thread({ results: [pull], session: put }))).toBeNull()
  })

  it('offers a proposed move, whatever else is proposed', () => {
    expect(nextStep(thread({ proposals: [proposal('done'), proposal('move')], results: [pull] }))).toEqual({ kind: 'proposal', proposal: proposal('move') })
  })
})

describe('summaryBehind', () => {
  it('is current until the person writes after it', () => {
    expect(summaryBehind(session(), [said('2026-12-25T09:00:00.000Z')], [])).toBeNull()
    expect(summaryBehind(session(), [said(LATER)], [])).toBe(Date.parse(LATER))
  })

  it('counts a message being sent or waiting, before any event shows it', () => {
    expect(summaryBehind(session(), [], [{ kind: 'turn', sessionId: 'cs_1', turnId: 'tn_1', input: 'x', key: 'k', at: 0 }])).toBe(Infinity)
    expect(summaryBehind(session(), [], [{ kind: 'turn', sessionId: 'cs_2', turnId: 'tn_1', input: 'x', key: 'k', at: 0 }])).toBeNull()
    expect(summaryBehind(session({ inbox: [{ id: 'tn_1', kind: 'turn', by: 'usr_1', at: LATER, text: 'x', error: null }] }), [], [])).toBe(Date.parse(LATER))
  })

  it('ignores what the platform or another agent passes on, and a refused message', () => {
    expect(summaryBehind(session(), [said(LATER, { id: 'platform', via: 'platform' } as ApiEvent['actor'])], [])).toBeNull()
    expect(summaryBehind(session(), [said(LATER, { id: 'agent:cs_9', via: 'agent' } as ApiEvent['actor'])], [])).toBeNull()
    expect(summaryBehind(session({ inbox: [{ id: 'tn_1', kind: 'turn', by: 'usr_1', at: LATER, text: 'x', error: 'inbox_full' }] }), [], [])).toBeNull()
  })

  it('is current again once the agent writes or confirms it after the message', () => {
    const page = { summary: 'Where it stands', at: '2026-12-25T10:06:00.000Z', replies: [], hiddenAt: null }
    expect(summaryBehind(session({ page }), [said(LATER)], [])).toBeNull()
  })
})

describe('summaryWaits', () => {
  const sent = Date.parse(LATER)
  const ended = (type: string, createdAt: string) => ({ type, createdAt }) as unknown as ApiEvent

  it('while the agent works on what the person here just sent', () => {
    expect(summaryWaits(session(), [], null, 0)).toBe(false)
    expect(summaryWaits(session(), [], Infinity, sent)).toBe(true)
    expect(summaryWaits(session(), [ended('turn.completed', '2026-12-25T10:01:00.000Z')], sent, sent - 1000)).toBe(true)
  })

  it('not for someone who came back since, nor once the turn ended without a new one', () => {
    expect(summaryWaits(session(), [], sent, sent + 1000)).toBe(false)
    for (const type of ['turn.completed', 'turn.failed', 'turn.cancelled'])
      expect(summaryWaits(session(), [ended(type, '2026-12-25T10:09:00.000Z')], sent, sent - 1000)).toBe(false)
  })
})
