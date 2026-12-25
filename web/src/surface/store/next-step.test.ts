import { describe, expect, it } from 'vitest'
import type { ApiEvent, Pending, SessionRow } from '@opencomputer/sdk/computer'
import { summaryBehind } from './next-step'

const AT = '2026-12-25T10:00:00.000Z'
const session = (over: Partial<SessionRow> = {}) =>
  ({ id: 'cs_1', inbox: [], page: { summary: 'Where it stands', at: AT, replies: [], hiddenAt: null }, ...over }) as SessionRow
const said = (createdAt: string, actor: ApiEvent['actor'] = { id: 'usr_1' } as ApiEvent['actor']) =>
  ({ type: 'message.received', createdAt, actor, data: { input: 'hi' } }) as unknown as ApiEvent
const LATER = '2026-12-25T10:05:00.000Z'

describe('summaryBehind', () => {
  it('is current until the person writes after it', () => {
    expect(summaryBehind(session(), [said('2026-12-25T09:00:00.000Z')], [])).toBe(false)
    expect(summaryBehind(session(), [said(LATER)], [])).toBe(true)
  })

  it('counts a message being sent or waiting, before any event shows it', () => {
    expect(summaryBehind(session(), [], [{ kind: 'turn', sessionId: 'cs_1', turnId: 'tn_1', input: 'x', key: 'k', at: 0 } as Pending])).toBe(true)
    expect(summaryBehind(session(), [], [{ kind: 'turn', sessionId: 'cs_2', turnId: 'tn_1', input: 'x', key: 'k', at: 0 } as Pending])).toBe(false)
    expect(summaryBehind(session({ inbox: [{ id: 'tn_1', kind: 'turn', by: 'usr_1', at: LATER, text: 'x', error: null }] }), [], [])).toBe(true)
  })

  it('ignores what the platform or another agent passes on, and a refused message', () => {
    expect(summaryBehind(session(), [said(LATER, { id: 'platform', via: 'platform' } as ApiEvent['actor'])], [])).toBe(false)
    expect(summaryBehind(session(), [said(LATER, { id: 'agent:cs_9', via: 'agent' } as ApiEvent['actor'])], [])).toBe(false)
    expect(summaryBehind(session({ inbox: [{ id: 'tn_1', kind: 'turn', by: 'usr_1', at: LATER, text: 'x', error: 'inbox_full' }] }), [], [])).toBe(false)
  })

  it('is current again once the agent writes or confirms it after the message', () => {
    const page = { summary: 'Where it stands', at: '2026-12-25T10:06:00.000Z', replies: [], hiddenAt: null }
    expect(summaryBehind(session({ page }), [said(LATER)], [])).toBe(false)
  })
})
