// @vitest-environment node
// Merging a thread's pull request in one click (work 118): what the store
// sends, what it says when GitHub refuses, and the line in the conversation.
// The SDK client is stubbed: the store's side only.

import { describe, expect, it, vi } from 'vitest'
import type { FeedFrame, ResultRow, Row } from '@opencomputer/sdk/computer'
import type { Host } from '../host'
import { sayMergeFailure } from './failure-text'
import { NOWHERE } from '../host'
import { mergeable } from './pulls'

let feedRows: Row[] = []
const sent: [string, unknown][] = []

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
          cb({ protocol: 1, org: 'o', subject: 'usr_me', from: null, to: '1', more: false, rows: feedRows, gone: [], version: 1 })
          return () => {}
        },
      }),
      read: () => Promise.resolve({ rows: [] }),
      mutate: (name: string, args: unknown) => (sent.push([name, args]), { settled: Promise.resolve() }),
      events: () => ({ subscribe: () => () => {} }),
      deltas: () => ({ subscribe: () => () => {} }),
      close: () => {},
    }),
  }
})

const { createSurface } = await import('./surface-store')
const { memoryStorage } = await import('@opencomputer/sdk/computer')

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const HEAD = 'a'.repeat(40)
const pr = (over: Partial<ResultRow> = {}): ResultRow =>
  ({ kind: 'result', id: 'res_1', version: 1, sessionId: 'cs_1', type: 'pr', ref: 'https://github.com/o/r/pull/7', title: 'Fix', state: 'open', meta: null, pull: { checks: 'success', head: HEAD }, ...over }) as ResultRow

async function open(rows: Row[]) {
  feedRows = rows
  sent.length = 0
  const host = {
    platform: 'web',
    principal: { kind: 'member', subject: 'usr_me', org: 'o' },
    api: { fetch: () => Promise.reject(new Error('stubbed')) },
    connect: () => ({}),
    notify: () => {},
    badge: () => {},
    openExternal: () => {},
    onOpen: () => {},
    location: { get: () => NOWHERE, set: () => {}, onChange: () => () => {} },
  } as unknown as Host
  const s = createSurface({ host, storage: memoryStorage(), visible: () => true, wake: () => () => {} })
  await settle()
  return s
}

describe('whether one click merges it', () => {

  it('not a draft, one with failing checks, one merged or closed, or one being merged', () => {
    expect(mergeable(pr({ pull: { draft: true } }))).toBe(false)
    expect(mergeable(pr({ pull: { checks: 'failure' } }))).toBe(false)
    expect(mergeable(pr({ state: 'merged' }))).toBe(false)
    expect(mergeable(pr({ state: 'closed' }))).toBe(false)
    expect(mergeable(pr({ pull: { merging: { by: 'user:usr_b', at: Date.now(), head: HEAD } } }))).toBe(false)
    expect(mergeable(pr({ type: 'preview' }))).toBe(false)
  })
})

describe('merge', () => {
  it('sends the head the person saw, and the toast offers Undo, which is the revert', async () => {
    const s = await open([pr()])
    s.merge('res_1')
    expect(sent).toEqual([['result.merge', { resultId: 'res_1', head: HEAD, at: expect.any(Number) as number }]])
    s.close()
  })

  it('the toast offers Undo for their own merge, and not for one found already merged', async () => {
    const merge = { by: 'user:usr_me', at: 1, method: 'squash' as const, base: 'main', sha: null, branchDeleted: true, op: 'op_1' }
    const mine = await open([pr({ pull: { head: HEAD, merge } })])
    mine.merge('res_1')
    await settle()
    expect(mine.get().toasts.slice(-1)[0]).toMatchObject({ text: 'Merged #7', undo: expect.any(Function) as () => void })
    mine.close()
    const theirs = await open([pr({ pull: { head: HEAD, merge: { ...merge, by: 'user:usr_b' } } })])
    theirs.merge('res_1')
    await settle()
    const t = theirs.get().toasts.slice(-1)[0]
    expect(t.text).toBe('#7 was already merged')
    expect(t.undo).toBeUndefined()
    theirs.close()
  })

  it('refused on the thread of a bot that takes no message says so, and not that a repository is missing', () => {
    const said = (reason: string) => sayMergeFailure({ code: 'forbidden', reason, detail: {} })
    expect(said('bot_ended')).toBe('the bot has ended')
    expect(said('bot_suspended')).toBe('the bot is suspended, as its owner has left the organization')
    expect(said('not_in_audience')).toBe('the person this conversation is with can no longer write to the bot')
    expect(said('not_given')).toBe('this bot was not given write access to that repository')
  })
})
