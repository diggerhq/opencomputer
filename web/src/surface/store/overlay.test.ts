import { describe, expect, it } from 'vitest'
import type { NeedRow, SessionRow } from '@opencomputer/sdk/computer'
import { overlay } from './overlay'
import { emptyRows } from './rows'

const SID = 'cs_1'
const refused = { id: 'tn_refused', kind: 'turn', by: 'user:usr_me', at: '2026-12-17T01:00:00.000Z', text: 'hello', error: 'unavailable', message: 'try again' }
const session = { kind: 'session', id: SID, version: 1, title: 't', status: 'running', asks: [], blocked: false, inbox: [refused], settings: {} } as unknown as SessionRow

describe('overlay', () => {
  it('takes a dismissed "Not sent" message out of the inbox at once', () => {
    const rows = { ...emptyRows(), session: new Map([[SID, session]]) }
    const out = overlay(rows, [{ key: 'k', kind: 'dismiss', sessionId: SID, askId: 'tn_refused', at: 0 }], 'usr_me')
    expect(out.session.get(SID)?.inbox).toEqual([])
    expect(rows.session.get(SID)?.inbox).toEqual([refused])
  })

  // The server's rule too (services/managed-agents mutations/page.ts): what is left keeps the summary.
  it('puts away the question on screen first, and the summary only with the last one', () => {
    const page = { summary: 'Where it stands.', at: '2026-12-17T01:00:00.000Z', replies: ['Go on'], hiddenAt: null }
    const need = (id: string) => [id, { kind: 'need', id, sessionId: SID, state: 'open' } as unknown as NeedRow] as const
    const rows = { ...emptyRows(), session: new Map([[SID, { ...session, page }]]), need: new Map([need('nd_1'), need('nd_2')]) }
    const away = (key: string, needId: string) => ({ key, kind: 'mutation' as const, name: 'page.dismiss' as const, args: { sid: SID, needId }, at: 0 })
    const one = overlay(rows, [away('a', 'nd_1')], 'usr_me')
    expect([one.need.get('nd_1')?.state, one.need.get('nd_2')?.state, one.session.get(SID)?.page?.hiddenAt]).toEqual(['void', 'open', null])
    const both = overlay(rows, [away('a', 'nd_1'), away('b', 'nd_2')], 'usr_me')
    expect(both.session.get(SID)?.page).toMatchObject({ summary: 'Where it stands.', replies: [] })
    expect(both.session.get(SID)?.page?.hiddenAt).toBeTruthy()
  })

  it('highlights a passage once, and takes it away by its words', () => {
    const set = (highlightId: string, on: boolean) => ({
      key: `${highlightId}${on}`,
      kind: 'mutation' as const,
      name: 'highlight.set' as const,
      args: { highlightId, sid: SID, seq: 6, passage: 'open it again', on },
      at: 0,
    })
    const rows = { ...emptyRows(), session: new Map([[SID, session]]) }
    const marked = overlay(rows, [set('hl_1', true), set('hl_2', true)], 'usr_me')
    expect([...marked.highlight.values()]).toMatchObject([{ id: 'hl_1', sessionId: SID, atSeq: 6, passage: 'open it again' }])
    expect(overlay(rows, [set('hl_1', true), set('hl_3', false)], 'usr_me').highlight.size).toBe(0)
  })
})
