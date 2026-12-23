import { describe, expect, it } from 'vitest'
import type { SessionRow } from '@opencomputer/sdk/computer'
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
})
