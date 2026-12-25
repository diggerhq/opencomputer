// @vitest-environment node
// Work 194: a passage's name, its address, and Look at this as it is sent and read back.

import { describe, expect, it } from 'vitest'
import type { ApiEvent, OpRow } from '@opencomputer/sdk/computer'
import { linked, lookOf, lookText, passageKey, seqOf, sentOf, threadRef } from './passage'
import { anchorKey, buildTranscript } from './transcript'

const URL = 'https://app.example.com/computer/work/t/cs_a1'

describe('passageKey', () => {
  it('is all of a short passage, on one line', () => {
    expect(passageKey('  quit it\n\nand open  it ')).toBe('quit it and open it')
  })
  it('is the two ends of a long one, with no half characters', () => {
    const k = passageKey('a'.repeat(79) + '😀' + 'b'.repeat(200) + '😀' + 'c'.repeat(49))
    expect(k).toBe(`${'a'.repeat(79)}…${'c'.repeat(49)}`)
  })
})

describe('threadRef', () => {
  it('reads a thread, and a place in it, from an address on any host', () => {
    expect(threadRef(URL)).toEqual({ id: 'cs_a1', at: null, q: null })
    expect(threadRef(`${URL}?at=6&q=quit+it+%26+go`)).toEqual({ id: 'cs_a1', at: 6, q: 'quit it & go' })
    expect(threadRef('/t/cs_a1?at=6')).toEqual({ id: 'cs_a1', at: 6, q: null })
  })
  it('is null for any other address', () => {
    expect(threadRef('https://github.com/o/r/pull/7')).toBeNull()
    expect(threadRef(undefined)).toBeNull()
  })
})

describe('Look at this', () => {
  const from = linked('Fix [the] thing', `${URL}?at=6&q=two+lines`)
  it('reads back the place and the passage', () => {
    const text = lookText(from, 'two\n\nlines')
    expect(text).toBe(`Look at this, from [Fix the thing](${URL}?at=6&q=two+lines):\n\n> two\n>\n> lines`)
    expect(lookOf(text)).toEqual({ ref: { id: 'cs_a1', at: 6, q: 'two lines' }, passage: 'two\n\nlines' })
  })
  it('is nothing else a person writes', () => {
    expect(lookOf('Look at this please')).toBeNull()
    expect(lookOf(`${lookText(from, 'a')}\n\nand fix it`)).toBeNull()
  })
  it('is found again from the highlight it was sent from', () => {
    const op = (id: string, args: object): OpRow =>
      ({ kind: 'op', id, version: 1, name: 'route', args, result: null, at: 1, undoneAt: null, undoOf: null }) as unknown as OpRow
    const text = lookText(from, 'two lines')
    const ops = [op('a', { from: { sid: 'cs_a1' }, state: 'sent', to: 'cs_z9', text }), op('b', { from: { sid: 'cs_a1' }, state: 'sent', to: 'cs_z9', text: 'hello' }), op('c', { from: { sid: 'cs_b2' }, state: 'sent', to: 'cs_z9', text })]
    expect(sentOf(ops, 'cs_a1', 6, 'two lines').map((r) => r.id)).toEqual(['a'])
    expect(sentOf(ops, 'cs_a1', 6, 'two')).toEqual([])
  })
})

describe('a message and its event', () => {
  // Sent while a turn ran: the agent read it later, and it is drawn there.
  const ev = (seq: number, type: string, data: object, turnId = 't1'): ApiEvent =>
    ({ id: `e${seq}`, seq, type, data, turnId, createdAt: `2026-01-01T00:00:0${seq}Z` }) as unknown as ApiEvent
  const events = [
    ev(1, 'message.received', { messageId: 'm1', input: 'start' }),
    ev(2, 'message.received', { messageId: 'm2', input: 'and this' }),
    ev(3, 'message.completed', { blockId: 'b1', text: 'first' }),
    ev(4, 'message.completed', { text: 'second' }),
  ]
  it('are found from each other', () => {
    expect(['m1', 'm2', 'b1', 'e4', 'nope'].map((k) => seqOf(events, k))).toEqual([1, 2, 3, 4, null])
  })
  it('an address of a message leads to that message', () => {
    const items = buildTranscript(events, 'usr_me')
    for (const e of events) expect(seqOf(events, anchorKey(items, events, e.seq, null)!)).toBe(e.seq)
    // Drawn out of order, as one read later is.
    expect(anchorKey([...items].reverse().map((i) => ({ ...i, at: '2026-01-01T00:00:09Z' })), events, 2, null)).toBe('m2')
  })
})
