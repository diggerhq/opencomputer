// @vitest-environment node
// A message sent Elsewhere (work 182): its receipt, where it is shown, and the lines threads carry.
import { describe, expect, it } from 'vitest'
import type { OpRow, Pending } from '@opencomputer/sdk/computer'
import { overlay } from './overlay'
import { beganFork, receipts, routeView, sentFrom, sentItems } from './routes'
import { emptyRows, type Rows } from './rows'
import { opLines, type Item } from './transcript'

const NOW = 10_000_000
const op = (id: string, args: object, over: Partial<OpRow> = {}): OpRow =>
  ({ kind: 'op', id, version: 1, at: NOW - 1_000, by: 'user:usr_me', name: 'route', inverse: null, fields: {}, sessionId: 'cs_a', trackId: null, atSeq: null, undoneBy: null, ...over,
    args: { text: 'fix the email', from: { sid: 'cs_a', seq: 4 }, state: 'sent', to: 'cs_b', started: false, turnId: 'tn_1', why: 'It is on this', ...args } })
const ids = (ops: OpRow[], sid: string | null, seen: string[] = []) => receipts(ops, sid, seen, NOW).map((r) => r.id)
const rowsOf = (...ops: OpRow[]): Rows => ({ ...emptyRows(), op: new Map(ops.map((o) => [o.id, o])) })
const wrote = (name: string, args: object) => ({ kind: 'mutation', key: 'k', at: NOW, name, args }) as unknown as Pending
const shown = (rows: Rows, p: Pending) => {
  const { placed, held } = sentItems(overlay(rows, [p], 'usr_me').op.values(), 'cs_a')
  return [...placed, ...held].map((i) => routeView((i as Extract<Item, { kind: 'sent' }>).op))
}

describe('sent elsewhere', () => {
  const inThread = (ops: OpRow[], sid = 'cs_a') => {
    const { placed, held } = sentItems(ops, sid)
    return [placed.map((i) => i.key), held.map((i) => i.key)]
  }

  it('stays in the conversation it was written in, whatever its age; one that waits for a yes is at its end', () => {
    const old = op('op_1', {}, { at: 1 })
    const waits = op('op_w', { state: 'confirm', turnId: null })
    expect(inThread([old, waits, op('op_2', { state: 'asking', to: null })])).toEqual([['op_1', 'op_2'], ['op_w']])
    expect(inThread([old, waits], 'cs_b')).toEqual([[], []])
  })

  it('is not there twice when the person sent it back to the thread', () => {
    expect(inThread([op('op_1', { to: 'cs_a', why: null })])).toEqual([[], []])
  })

  it('is above the box only where its conversation is not: waiting for a yes, or its thread deleted', () => {
    const waits = op('op_w', { state: 'confirm', turnId: null }, { at: 1 })
    expect(ids([waits], 'cs_a')).toEqual([])
    for (const sid of ['cs_z', null]) expect(ids([waits], sid)).toEqual(['op_w'])
    for (const sid of ['cs_a', 'cs_b', null]) expect(ids([op('op_1', {})], sid)).toEqual([])
    const lost = op('op_2', { from: null })
    expect(ids([lost], null)).toEqual(['op_2'])
    expect(ids([lost], 'cs_a')).toEqual([])
    expect(ids([lost], null, ['op_2'])).toEqual([])
    expect(ids([{ ...lost, at: NOW - 61 * 60_000 }], null)).toEqual([])
    expect(ids([op('op_x', { from: null, state: 'confirm' })], null)).toEqual(['op_x'])
  })

  it('one about their threads becomes one sent when Not that sends it on', () => {
    const edit = { op: 'op_e', did: 'Moved 2 threads', offers: [], left: null }
    const o = op('op_1', { state: 'arranged', to: null, turnId: null, edit })
    expect(inThread([o])).toEqual([['op_1'], []])
    const [after] = shown(rowsOf(o), wrote('route.correct', { opId: 'op_1', to: 'cs_c' }))
    expect(after).toMatchObject({ state: 'sent', to: 'cs_c' })
    expect(after.edit).toBeUndefined()
  })

  it('follows the person at once: looking, sent, sent elsewhere', () => {
    expect(shown(emptyRows(), wrote('say', { text: 'hi', from: { sid: 'cs_a', seq: 4 } }))).toMatchObject([{ text: 'hi', state: 'asking', from: 'cs_a' }])
    expect(shown(rowsOf(op('op_1', { state: 'confirm' })), wrote('route.confirm', { opId: 'op_1' }))).toMatchObject([{ state: 'sent', to: 'cs_b' }])
    expect(shown(rowsOf(op('op_1', {})), wrote('route.correct', { opId: 'op_1', to: 'cs_c' }))).toMatchObject([{ state: 'sent', to: 'cs_c', why: null }])
    expect(shown(rowsOf(op('op_1', {})), wrote('route.correct', { opId: 'op_1' }))).toMatchObject([{ state: 'asking', to: null }])
  })
})

describe('in the threads', () => {
  it('a message that began a fork says so', () => {
    expect(beganFork([op('op_1', { forked: true })], 'tn_1')).toBe(true)
    expect(beganFork([op('op_1', {})], 'tn_1')).toBe(false)
    expect(beganFork([op('op_1', { forked: true })], 'tn_2')).toBe(false)
  })

  it('a message says which thread it was sent from, unless it is this one', () => {
    expect(sentFrom([op('op_1', {})], 'tn_1')).toBe('cs_a')
    expect(sentFrom([op('op_1', {})], 'tn_2')).toBeNull()
    expect(sentFrom([op('op_1', { to: 'cs_a' })], 'tn_1')).toBeNull()
  })

  it('a change to several threads is a line in each it moved or named, undone together', () => {
    const names = { thread: (id: string) => ({ cs_a: 'Build', cs_b: 'Node' })[id] ?? '' }
    const items = [{ thread: 'cs_a', under: 'cs_b' }, { thread: 'cs_a', title: 'Image' }, { thread: 'cs_c', earlier: true }]
    const edit = { ...op('op_e', {}, { name: 'work.edit', by: 'agent:cs_actor', sessionId: null }), args: { items, why: 'As you asked' } }
    expect(opLines([edit], { sessionId: 'cs_a' }, names)).toMatchObject([{ text: 'Moved under **Node** · Renamed to **Image** · with 1 other thread', undo: 'op_e' }])
    expect(JSON.stringify(opLines([edit], { sessionId: 'cs_c' }, names))).toContain('"Put in Earlier')
    expect(opLines([edit], { sessionId: 'cs_z' }, names)).toEqual([])
    expect(opLines([{ ...edit, undoneBy: 'op_u' }], { sessionId: 'cs_a' }, names)).toMatchObject([{ undo: undefined, undone: true }])
  })
})
