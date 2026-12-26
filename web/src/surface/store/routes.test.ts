// @vitest-environment node
// A message sent Elsewhere (work 182): its receipt, where it is shown, and the lines threads carry.
import { describe, expect, it } from 'vitest'
import type { OpRow } from '@opencomputer/sdk/computer'
import { beganFork, receipts } from './routes'

const NOW = 10_000_000
const op = (id: string, args: object, over: Partial<OpRow> = {}): OpRow =>
  ({ kind: 'op', id, version: 1, at: NOW - 1_000, by: 'user:usr_me', name: 'route', inverse: null, fields: {}, sessionId: 'cs_a', trackId: null, atSeq: null, undoneBy: null, ...over,
    args: { text: 'fix the email', from: { sid: 'cs_a', seq: 4 }, state: 'sent', to: 'cs_b', started: false, turnId: 'tn_1', why: 'It is on this', ...args } })
const ids = (ops: OpRow[], sid: string | null, seen: string[] = []) => receipts(ops, sid, seen, NOW).map((r) => r.id)

describe('sent elsewhere', () => {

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

  it('a message that began a fork says so', () => {
    expect(beganFork([op('op_1', { forked: true })], 'tn_1')).toBe(true)
    expect(beganFork([op('op_1', {})], 'tn_1')).toBe(false)
    expect(beganFork([op('op_1', { forked: true })], 'tn_2')).toBe(false)
  })
})
