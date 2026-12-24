// @vitest-environment happy-dom
// A deploy while the page is open: the shell finds the server serves a newer build, and loads it
// when the person next moves, so they never sit on an old one. The SDK client is stubbed.

import { describe, expect, it, vi } from 'vitest'
import type { FeedFrame } from '@opencomputer/sdk/computer'
import type { Host, Location } from '../host'
import { NOWHERE } from '../host'

const reads: string[] = []
const answer: (path: string) => Promise<unknown> = () => Promise.resolve({ rows: [] })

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
      read: (path: string) => (reads.push(path), answer(path)),
      mutate: () => ({ settled: Promise.resolve() }),
      events: () => ({ subscribe: () => () => {} }),
      deltas: () => ({ subscribe: () => () => {} }),
      close: () => {},
    }),
  }
})

const { createSurface } = await import('./surface-store')
const { memoryStorage } = await import('@opencomputer/sdk/computer')


function open(newer: boolean) {
  let loc: Location = NOWHERE
  const reload = vi.fn()
  const host = {
    platform: 'web',
    principal: { kind: 'member', subject: 'usr_me', org: 'o' },
    api: { fetch: () => Promise.reject(new Error('stubbed')) },
    connect: () => ({}),
    notify: () => {},
    badge: () => {},
    openExternal: () => {},
    onOpen: () => {},
    location: { get: () => loc, set: (l: Location) => void (loc = l), onChange: () => () => {} },
    build: { newer: () => Promise.resolve(newer), reload },
  } as unknown as Host
  const s = createSurface({ host, storage: memoryStorage(), visible: () => true })
  return { s, reload }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('a newer build on the server', () => {
  it('reloads the shell at the next move, not while the person is in the middle of something', async () => {
    const { s, reload } = open(true)
    await settle()
    await settle()
    expect(s.get().stale).toBe(true)
    expect(reload).not.toHaveBeenCalled()
    s.openHome()
    expect(reload).toHaveBeenCalledTimes(1)
    s.close()
  })

  it('does nothing when the build is the same', async () => {
    const { s, reload } = open(false)
    await settle()
    await settle()
    s.openHome()
    expect(s.get().stale).toBe(false)
    expect(reload).not.toHaveBeenCalled()
    s.close()
  })
})
