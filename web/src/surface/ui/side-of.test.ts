import { describe, expect, it } from 'vitest'
import type { ArrangementRow, NeedRow, ResultRow, SessionRow } from '@opencomputer/sdk/computer'
import { Draft, emptyRows, type Rows } from '../store/rows'
import { threadView } from '../store/views'
import { foldMade, sideOf } from './side-of'
import { deviceOf } from './device-meta'

// A thread page's side column: drawn only when it has something, a device alone shows as before,
// and a thing's column holds what waits under it, its threads and what they made.

const ME = 'usr_me'
const session = (id: string, over: Partial<SessionRow> = {}): SessionRow =>
  ({
    kind: 'session',
    id,
    version: 1,
    title: id,
    status: 'idle',
    owner: { id: ME, name: 'Me' },
    lastSeq: 1,
    lastText: null,
    lastTurn: null,
    lastAgentSeq: 1,
    asks: [],
    blocked: false,
    inbox: [],
    machine: 'm',
    parentSession: null,
    position: 1,
    doneAt: null,
    keep: false,
    earlierAt: null,
    ...over,
  }) as unknown as SessionRow
const result = (id: string, sessionId: string, type: string): ResultRow =>
  ({ kind: 'result', id, version: 1, sessionId, type, ref: `ref-${id}`, title: id, state: null, stateAt: null, meta: { state: 'ready' }, pull: null }) as unknown as ResultRow
const need = (id: string, sessionId: string): NeedRow =>
  ({ kind: 'need', id, version: 1, sessionId, what: 'Which one?', options: null, recommend: null, holds: null, state: 'open', answer: null, createdAt: 1, atSeq: 1, atCall: null }) as unknown as NeedRow

function rowsOf(...rows: (SessionRow | ResultRow | NeedRow | ArrangementRow)[]): Rows {
  const d = new Draft(emptyRows())
  for (const r of rows) d.set(r)
  return d.done()
}
const side = (rows: Rows, sid: string) => {
  const t = threadView(rows, ME, sid)!
  return sideOf(rows, t, deviceOf(t.results) ?? null)
}

describe('the side column', () => {
  it('is not drawn for a thread with nothing beside its conversation', () => {
    expect(side(rowsOf(session('a')), 'a')).toBeNull()
  })

  it('shows a thread with only a device its device', () => {
    const s = side(rowsOf(session('a'), result('d', 'a', 'device')), 'a')!
    expect(s.device?.id).toBe('d')
    expect(s.under).toBe(false)
    expect(s.needs).toEqual([])
  })

  it('lists what waits under a thing, its threads, and what they made', () => {
    const rows = rowsOf(
      session('top'),
      session('kid', { parentSession: 'top' }),
      result('pr', 'kid', 'pr'),
      need('n1', 'kid'),
    )
    const s = side(rows, 'top')!
    expect(s.under).toBe(true)
    expect(s.needs.map((n) => n.id)).toEqual(['n1'])
    expect(s.made.map((m) => [m.result.id, m.from])).toEqual([['pr', 'kid']])
    expect(s.doc).toBe(true)
  })

  it('says what this page does not show, and shows it on the page of the thread that made it', () => {
    const rows = rowsOf(session('top'), session('kid', { parentSession: 'top' }), result('pr', 'kid', 'pr'), {
      kind: 'arrangement', id: 'top:pr', version: 1, sessionId: 'top', thing: 'pr', visible: false, setBy: 'agent:top',
    })
    expect(side(rows, 'top')!.made.map((m) => m.visible)).toEqual([false])
    expect(side(rows, 'kid')!.made.map((m) => m.visible)).toEqual([true])
  })

  it('leaves a thread its own needs in the conversation', () => {
    const s = side(rowsOf(session('a'), need('n1', 'a'), result('r', 'a', 'preview')), 'a')!
    expect(s.needs).toEqual([])
    expect(s.made).toHaveLength(1)
  })

  it('folds many files behind the rest of what was made, and lists a few in place', () => {
    const many = side(rowsOf(session('a'), result('f1', 'a', 'file'), result('pr', 'a', 'pr'), result('f2', 'a', 'file'), result('f3', 'a', 'file'), result('f4', 'a', 'file')), 'a')!
    const f = foldMade(many.made)
    expect(f.kept.map((m) => m.result.id)).toEqual(['pr'])
    expect(f.folded.map((m) => m.result.id)).toEqual(['f1', 'f2', 'f3', 'f4'])
    const few = foldMade(side(rowsOf(session('a'), result('f1', 'a', 'file'), result('pr', 'a', 'pr')), 'a')!.made)
    expect(few.kept.map((m) => m.result.id)).toEqual(['pr', 'f1'])
    expect(few.folded).toEqual([])
  })
})
