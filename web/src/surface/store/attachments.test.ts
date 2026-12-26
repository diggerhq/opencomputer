// @vitest-environment node
// Files on a composer (work 126), at the level of the store: which session a
// composer's files are uploaded to, what a send carries, and what a refusal
// gives back. The SDK client is stubbed: the store's side only.

import { describe, expect, it, vi } from 'vitest'
import type { Failure, FeedFrame, Pending, Row } from '@opencomputer/sdk/computer'
import type { Host } from '../host'
import { NOWHERE } from '../host'

let fail: (f: Failure) => void = () => {}
const feedRows: Row[] = []
const calls: { name: string; args: unknown[] }[] = []
let attached = 0
let refuse: Error | null = null
const capabilities: unknown = { models: [], modes: [], features: { steer: true } }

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
      failures: { subscribe: (cb: (f: Failure) => void) => ((fail = cb), () => {}) },
      feed: () => ({
        subscribe: (cb: (f: FeedFrame) => void) => {
          cb({ protocol: 1, org: 'o', subject: 'usr_me', from: null, to: '1', more: false, rows: feedRows, gone: [], version: 1 })
          return () => {}
        },
      }),
      read: (path: string) => Promise.resolve(path === '/capabilities' ? { capabilities } : { rows: [] }),
      mutate: (name: string, args: unknown) => {
        calls.push({ name: `mutate:${name}`, args: [args] })
        return { settled: Promise.resolve() }
      },
      events: () => ({ subscribe: () => () => {} }),
      deltas: () => ({ subscribe: () => () => {} }),
      attach: (sessionId: string, file: Blob) => {
        calls.push({ name: 'attach', args: [sessionId, file] })
        if (refuse) throw refuse
        return { id: `at_${++attached}`, state: signal(null) }
      },
      removeAttachment: (id: string) => {
        calls.push({ name: 'removeAttachment', args: [id] })
        return Promise.resolve()
      },
      send: (sid: string, input: string, o: unknown) => {
        calls.push({ name: 'send', args: [sid, input, o] })
        return { turnId: 'tn_x', settled: Promise.resolve() }
      },
      createSession: (body: { id?: string }) => {
        calls.push({ name: 'createSession', args: [body] })
        return { id: body.id ?? 'cs_made', turnId: 'tn_y', settled: Promise.resolve() }
      },
      close: () => {},
    }),
  }
})

const { createSurface } = await import('./surface-store')
const { memoryStorage } = await import('@opencomputer/sdk/computer')

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const file = (name: string) => new File([new Uint8Array(4)], name, { type: 'text/plain' })

async function open(kept?: string) {
  calls.length = 0
  attached = 0
  refuse = null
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
  const s = createSurface({ host, storage: memoryStorage(), visible: () => true, wake: () => () => {}, kept: kept ? { get: () => kept, set: () => {} } : undefined })
  await settle()
  // What the stubbed client "holds": every id attached so far.
  const hold = () => s.store.setState({ attachments: calls.filter((c) => c.name === 'attach').map((_, i) => ({ id: `at_${i + 1}` })) as never })
  return { s, hold }
}

describe('attaching', () => {

  it("in a thread's composer go Elsewhere with the words, and leave the box", async () => {
    const { s, hold } = await open()
    s.attach('t:cs_1', [file('a.txt')])
    hold()
    s.elsewhere('cs_1', 'for the other one', 't:cs_1')
    expect(calls[calls.length - 1]).toMatchObject({ name: 'mutate:say', args: [{ text: 'for the other one', from: { sid: 'cs_1' }, attachments: ['at_1'] }] })
    expect(s.get().draftAttachments['t:cs_1']).toBeUndefined()
    // Without files, the words alone.
    s.elsewhere('cs_1', 'and this')
    expect(calls[calls.length - 1].args[0]).not.toHaveProperty('attachments')
    s.close()
  })

  it("from the start box to an existing thread: the files go up again for that thread, and the send carries them", async () => {
    const { s, hold } = await open()
    const a = file('a.txt')
    s.attach('new', [a])
    const started = s.get().startSession
    hold()
    s.send('cs_1', 'look at this', { draftKey: 'new' })
    expect(calls.slice(1).map((c) => [c.name, c.args[0]])).toEqual([
      ['attach', 'cs_1'],
      ['removeAttachment', 'at_1'],
      ['send', 'cs_1'],
    ])
    expect(started).not.toBe('cs_1')
    expect(calls[1].args[1]).toBe(a)
    expect(calls[calls.length - 1].args).toEqual(['cs_1', 'look at this', { ifBusy: undefined, attachments: ['at_2'] }])
    expect(s.get().draftAttachments.new).toBeUndefined()
    expect(s.get().startSession).toBeNull()
    s.close()
  })
})

describe('a refused message with files', () => {
  it('puts the files back in its composer with the text', async () => {
    const { s } = await open()
    const entry: Pending = { key: 'k1', kind: 'turn', sessionId: 'cs_1', turnId: 'tn_1', input: 'look', attachments: ['at_7'], at: 0 }
    fail({ entry, code: 'attachment_too_large', reason: '' })
    expect(s.get().drafts['t:cs_1']).toBe('look')
    expect(s.get().draftAttachments['t:cs_1']).toEqual(['at_7'])
    expect(s.get().toasts.slice(-1)[0]?.text).toBe('Your message was not sent: a file is over the size limit')
    s.close()
  })

  it('puts a start back in the start box, with its session id, so more files join it', async () => {
    const { s } = await open()
    const entry: Pending = { key: 'k2', kind: 'session', sessionId: 'cs_2', body: { id: 'cs_2', turnId: 'tn_2', input: 'build', attachments: ['at_8'] }, at: 0 }
    fail({ entry, code: 'attachment_not_ready', reason: '' })
    expect(s.get().drafts.new).toBe('build')
    expect(s.get().draftAttachments.new).toEqual(['at_8'])
    expect(s.get().startSession).toBe('cs_2')
    s.close()
  })
})
