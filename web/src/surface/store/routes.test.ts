// @vitest-environment node
// A message sent Elsewhere (work 182): its receipt, where it is shown, and the lines threads carry.
import { describe, expect, it } from 'vitest'
import type { OpRow, Pending } from '@opencomputer/sdk/computer'
import { overlay } from './overlay'
import { receipts, sentFrom } from './routes'
import { emptyRows, type Rows } from './rows'
import { opLines } from './transcript'

const NOW = 10_000_000
const op = (id: string, args: object, over: Partial<OpRow> = {}): OpRow =>
  ({ kind: 'op', id, version: 1, at: NOW - 1_000, by: 'user:usr_me', name: 'route', inverse: null, fields: {}, sessionId: 'cs_a', trackId: null, atSeq: null, undoneBy: null, ...over,
    args: { text: 'fix the email', from: { sid: 'cs_a', seq: 4 }, state: 'sent', to: 'cs_b', started: false, turnId: 'tn_1', why: 'It is on this', ...args } }) as OpRow
const ids = (ops: OpRow[], sid: string | null, seen: string[] = []) => receipts(ops, sid, seen, NOW).map((r) => r.id)
const rowsOf = (...ops: OpRow[]): Rows => ({ ...emptyRows(), op: new Map(ops.map((o) => [o.id, o])) })
const wrote = (name: string, args: object) => ({ kind: 'mutation', key: 'k', at: NOW, name, args }) as unknown as Pending
const shown = (rows: Rows, p: Pending) => receipts(overlay(rows, [p], 'usr_me').op.values(), 'cs_a', [], NOW)

describe('receipts', () => {
  it('are shown in the thread it was sent from, until dismissed or an hour old', () => {
    const o = op('op_1', {})
    expect(ids([o], 'cs_a')).toEqual(['op_1'])
    expect(ids([o], 'cs_b')).toEqual([])
    expect(ids([o], null)).toEqual([])
    expect(ids([o], 'cs_a', ['op_1'])).toEqual([])
    expect(ids([{ ...o, at: NOW - 61 * 60_000 }], 'cs_a')).toEqual([])
  })

  it('one that waits for a yes is shown everywhere, whatever its age, and beside any number sent', () => {
    const waits = op('op_w', { state: 'confirm', turnId: null }, { at: 1 })
    for (const sid of ['cs_a', 'cs_z', null]) expect(ids([waits], sid)).toEqual(['op_w'])
    const sent = [1, 2, 3, 4].map((n) => op(`op_${n}`, {}, { at: NOW - 100 + n }))
    expect(ids([waits, ...sent], 'cs_a')).toEqual(['op_w', 'op_2', 'op_3', 'op_4'])
  })

  it('follow the person at once: looking, sent, sent elsewhere', () => {
    expect(shown(emptyRows(), wrote('say', { text: 'hi', from: { sid: 'cs_a', seq: 4 } }))).toMatchObject([{ text: 'hi', state: 'asking', from: 'cs_a' }])
    expect(shown(rowsOf(op('op_1', { state: 'confirm' })), wrote('route.confirm', { opId: 'op_1' }))).toMatchObject([{ state: 'sent', to: 'cs_b' }])
    expect(shown(rowsOf(op('op_1', {})), wrote('route.correct', { opId: 'op_1', to: 'cs_c' }))).toMatchObject([{ state: 'sent', to: 'cs_c', why: null }])
    expect(shown(rowsOf(op('op_1', {})), wrote('route.correct', { opId: 'op_1' }))).toMatchObject([{ state: 'asking', to: null }])
  })
})

describe('in the threads', () => {
  it('a message says which thread it was sent from, unless it is this one', () => {
    expect(sentFrom([op('op_1', {})], 'tn_1')).toBe('cs_a')
    expect(sentFrom([op('op_1', {})], 'tn_2')).toBeNull()
    expect(sentFrom([op('op_1', { to: 'cs_a' })], 'tn_1')).toBeNull()
  })

  it('a link is a line in both, with a way there and an undo', () => {
    const names = { thread: (id: string) => ({ cs_a: 'Build', cs_b: 'Node' })[id] ?? '' }
    const link = { ...op('op_l', {}, { name: 'link', by: 'agent:cs_actor' }), args: { to: 'cs_b', why: 'Both change the image' } }
    expect(opLines([link], { sessionId: 'cs_a' }, names)).toMatchObject([{ text: 'Related to **Node** · Both change the image', open: 'cs_b', undo: 'op_l' }])
    expect(opLines([link], { sessionId: 'cs_b' }, names)).toMatchObject([{ text: 'Related to **Build** · Both change the image', open: 'cs_a' }])
    expect(opLines([link], { sessionId: 'cs_c' }, names)).toEqual([])
    expect(opLines([{ ...link, undoneBy: 'op_u' }], { sessionId: 'cs_a' }, names)).toMatchObject([{ undo: undefined, undone: true }])
  })
})
