import { describe, expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { Client } from '@opencomputer/sdk/computer'
import type { Host } from '../host'
import { emptyRows } from './rows'
import { draftsAndAttachments } from './surface-drafts'
import { blockNotifier } from './surface-notify'
import type { State } from './surface-state'
import type { ListView } from './views'

// The store's parts stand on their own (work 171 §3.3, item 9).

const listOf = (blocked: string[]): ListView =>
  ({
    threads: blocked.map((id) => ({ id, title: `T ${id}`, mark: 'blocked', ask: null, line: null })),
    tracks: [],
  }) as unknown as ListView

describe('blockNotifier', () => {
  const fake = () => {
    const notes: Parameters<Host['notify']>[0][] = []
    const badges: number[] = []
    const host = { notify: (n: (typeof notes)[0]) => void notes.push(n), badge: (n: number) => void badges.push(n) }
    return { notes, badges, notify: blockNotifier(host) }
  }

  it('announces only a block that is new, and only once synced', () => {
    const { notes, badges, notify } = fake()
    notify(listOf(['a']), true)
    expect(notes).toEqual([])
    expect(badges).toEqual([1])
    notify(listOf(['a', 'b']), false)
    expect(notes).toEqual([])
    notify(listOf(['a', 'b', 'c']), true)
    expect(notes.map((n) => n.threadId)).toEqual(['c'])
    expect(badges).toEqual([1, 2, 3])
  })

  it('sets the badge only when the count changes', () => {
    const { badges, notify } = fake()
    notify(listOf([]), true)
    notify(listOf([]), true)
    notify(listOf(['a']), true)
    expect(badges).toEqual([0, 1])
  })

  it('keeps its memory per notifier', () => {
    const one = fake()
    const two = fake()
    one.notify(listOf(['a']), true)
    two.notify(listOf(['a']), true)
    one.notify(listOf(['a', 'b']), true)
    expect(one.notes.map((n) => n.threadId)).toEqual(['b'])
    expect(two.notes).toEqual([])
  })
})

describe('draftsAndAttachments', () => {
  const make = () => {
    const store = createStore<State>(
      () => ({ rows: emptyRows(), drafts: {}, draftAttachments: {}, attachments: [], startSession: null, canAttach: true }) as unknown as State,
    )
    const d = draftsAndAttachments({ client: {} as Client, store, toast: () => {} })
    return { store, d }
  }

  it('keeps a draft by composer and drops an empty one', () => {
    const { store, d } = make()
    d.actions.setDraft('t:cs_1', 'hello')
    expect(store.getState().drafts).toEqual({ 't:cs_1': 'hello' })
    d.actions.setDraft('t:cs_1', '')
    expect(store.getState().drafts).toEqual({})
  })

  it("names a thread's composer by its session when no track's agent is that session", () => {
    const { d } = make()
    expect(d.draftKeyOf('cs_1')).toBe('t:cs_1')
  })

  it('sends only the files the client still holds', () => {
    const { store, d } = make()
    d.setDraftAttachments('new', ['at_1', 'at_2'])
    store.setState({ attachments: [{ id: 'at_2' }] as State['attachments'] })
    expect(d.attachmentsOf('new')).toEqual(['at_2'])
    d.dropUnknown(store.getState().attachments)
    expect(store.getState().draftAttachments).toEqual({ new: ['at_2'] })
  })
})
