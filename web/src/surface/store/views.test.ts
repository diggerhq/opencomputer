import { describe, expect, it } from 'vitest'
import type { MachineRow, SessionRow } from '@opencomputer/sdk/computer'
import { Draft, emptyRows, type Rows } from './rows'
import { listView, placesView, threadView } from './views'

// A brand-new organization's first message waits minutes for its machine to be made; the thread
// must say so rather than show "working" with nothing under it.

const SID = 'cs_0000000000000001'
const ORG = '7d046331-d0b8-45e4-a159-bf95f4812d9f'

function session(over: Partial<SessionRow> = {}): SessionRow {
  return {
    kind: 'session',
    id: SID,
    version: 1,
    title: 'ok lets see which repos can we see',
    status: 'starting',
    lastSeq: 0,
    lastText: null,
    lastTurn: null,
    lastAgentSeq: 0,
    asks: [],
    blocked: false,
    inbox: [],
    machine: ORG,
    ...over,
  } as unknown as SessionRow
}

const machine = (state: string, id = ORG) => ({ kind: 'machine', id, version: 1, state, revision: 1 }) as MachineRow

function rowsOf(...rows: (SessionRow | MachineRow)[]): Rows {
  const d = new Draft(emptyRows())
  for (const r of rows) d.set(r)
  return d.done()
}

describe('threadView: a thread waiting on its machine', () => {
  it('says the computer is being set up while the machine is provisioning', () => {
    const v = threadView(rowsOf(session(), machine('provisioning')), 'usr_me', SID)!
    expect(v.mark).toBe('working')
    expect(v.waiting).toMatch(/Setting up your computer/)
    expect(v.line).toBe(v.waiting)
  })

  it('names the machine of an optimistic row, which does not know its machine yet', () => {
    expect(threadView(rowsOf(session({ machine: '' }), machine('waking')), 'usr_me', SID)!.waiting).toBe('Waking your computer')
  })

  it('says the computer could not start when it failed', () => {
    expect(threadView(rowsOf(session(), machine('failed')), 'usr_me', SID)!.waiting).toBe('Your computer could not start')
  })

  it('says nothing once the machine is up or the thread has begun', () => {
    expect(threadView(rowsOf(session(), machine('ready')), 'usr_me', SID)!.waiting).toBeNull()
    expect(threadView(rowsOf(session({ status: 'running', lastSeq: 3 }), machine('provisioning')), 'usr_me', SID)!.waiting).toBeNull()
    expect(threadView(rowsOf(session()), 'usr_me', SID)!.waiting).toBeNull()
  })

  it('updates when only the machine row changes', () => {
    const first = rowsOf(session(), machine('provisioning'))
    const before = threadView(first, 'usr_me', SID)!
    const d = new Draft(first)
    d.set(machine('ready'))
    const after = threadView(d.done(), 'usr_me', SID)!
    expect(before.waiting).not.toBeNull()
    expect(after.waiting).toBeNull()
  })
})

describe('placesView: the threads a message can go to', () => {
  const at = (id: string, parentSession: string | null, minute: number) =>
    session({ id, title: id, parentSession, status: 'idle', lastActiveAt: `2026-12-25T10:0${minute}:00.000Z`, position: minute, owner: { id: 'usr_me', name: 'Me', email: null } })
  const rows = rowsOf(at('cs_other', null, 9), at('cs_here', null, 5), at('cs_child', 'cs_here', 4), at('cs_grandchild', 'cs_child', 3))
  const places = (but: string | null) => placesView(rows, 'usr_me', listView(rows, 'usr_me', { earlier: 0, done: 0 }), but).map((t) => [t.id, t.nested])

  it('sets a thread in under the one it belongs to', () => {
    expect(places(null)).toEqual([['cs_other', false], ['cs_here', false], ['cs_child', true], ['cs_grandchild', true]])
  })

  it('does not set the threads of the one left out in under the thread listed before it', () => {
    expect(places('cs_here')).toEqual([['cs_other', false], ['cs_child', false], ['cs_grandchild', true]])
  })
})
