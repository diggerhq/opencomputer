// @vitest-environment node
// A phone's panes are places in its history (work 195): back puts one away, and picking a thread in
// the list goes there. The SDK client is stubbed, and the history is the browser's in small.

import { describe, expect, it, vi } from 'vitest'
import type { FeedFrame } from '@opencomputer/sdk/computer'
import type { Host, Location } from '../host'
import { NOWHERE } from '../host'

vi.mock('@opencomputer/sdk/computer', async (actual) => {
  const sdk = await actual<typeof import('@opencomputer/sdk/computer')>()
  const signal = <T,>(v: T) => ({ get: () => v, subscribe: () => () => {} })
  return {
    ...sdk,
    createClient: () => ({
      ready: Promise.resolve(),
      status: { get: () => 'online', subscribe: (cb: (s: string) => void) => (cb('online'), () => {}) },
      pending: () => signal([]),
      attachments: () => signal([]),
      failures: { subscribe: () => () => {} },
      feed: () => ({
        subscribe: (cb: (f: FeedFrame) => void) => {
          cb({ protocol: 1, org: 'o', subject: 'usr_me', from: null, to: '1', more: false, rows: [], gone: [], version: 1 })
          return () => {}
        },
      }),
      read: () => Promise.resolve({ rows: [] }),
      mutate: () => ({ settled: Promise.resolve() }),
      events: () => ({ subscribe: () => () => {} }),
      held: () => Promise.resolve(null),
      deltas: () => ({ subscribe: () => () => {} }),
      close: () => {},
    }),
  }
})

const { createSurface } = await import('./surface-store')
const { memoryStorage } = await import('@opencomputer/sdk/computer')

// `first`: the page the app was opened on, with nothing of the app's behind it.
function open(first: Location) {
  const entries = [first]
  let changed: (l: Location) => void = () => {}
  const here = () => entries[entries.length - 1]
  const host = {
    platform: 'web',
    principal: { kind: 'member', subject: 'usr_me', org: 'o' },
    api: { fetch: () => Promise.reject(new Error('stubbed')) },
    connect: () => ({}),
    notify: () => {},
    badge: () => {},
    openExternal: () => {},
    onOpen: () => {},
    location: {
      get: here,
      set: (l: Location, o?: { replace?: boolean }) => {
        if (o?.replace) entries.pop()
        entries.push(l)
      },
      back: () => {
        if (entries.length < 2) return false
        entries.pop()
        changed(here())
        return true
      },
      onChange: (cb: (l: Location) => void) => ((changed = cb), () => {}),
    },
  } as unknown as Host
  const s = createSurface({ host, storage: memoryStorage(), visible: () => true, wake: () => () => {} })
  return { s, entries, at: () => s.get().loc }
}

const A = { ...NOWHERE, thread: 'cs_a' }
const B = { ...NOWHERE, thread: 'cs_b' }

describe("a phone's panes", () => {
  it('opens over the place, and back puts it away', () => {
    const { s, entries, at } = open(A)
    s.openPane('side')
    expect(at()).toEqual({ ...A, pane: 'side' })
    expect(entries).toHaveLength(2)
    s.back()
    expect(at()).toEqual(A)
    expect(entries).toEqual([A])
    s.close()
  })

  it('closes the same way, leaving no place behind it', () => {
    const { s, entries, at } = open(A)
    s.openPane('threads')
    s.closePane()
    expect(at()).toEqual(A)
    expect(entries).toEqual([A])
    s.close()
  })

  it('closes when the address it was opened on is the pane itself', () => {
    const { s, entries, at } = open({ ...A, pane: 'side' })
    s.closePane()
    expect(at()).toEqual(A)
    expect(entries).toEqual([A])
    s.close()
  })

  it('goes to the thread picked in the list, whose back is the list', () => {
    const { s, entries, at } = open(A)
    s.openPane('threads')
    s.openThread('cs_b')
    expect(at()).toEqual(B)
    expect(entries).toEqual([A, { ...A, pane: 'threads' }, B])
    s.back()
    expect(at()).toEqual({ ...A, pane: 'threads' })
    s.close()
  })

  it('only closes the list when the thread picked is the one under it', () => {
    const { s, entries, at } = open(A)
    s.openPane('threads')
    s.openThread('cs_a')
    expect(at()).toEqual(A)
    expect(entries).toEqual([A])
    s.close()
  })

  it('puts what was found in the place of the search', () => {
    const { s, entries, at } = open(A)
    s.openPane('search')
    s.openThread('cs_b')
    expect(at()).toEqual(B)
    expect(entries).toEqual([A, B])
    s.close()
  })

  it('goes home from a thread opened by a link, which has nothing behind it', () => {
    const { s, at } = open(A)
    s.back()
    expect(at()).toEqual(NOWHERE)
    s.close()
  })
})
