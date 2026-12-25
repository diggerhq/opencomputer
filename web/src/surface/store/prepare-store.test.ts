// @vitest-environment node
// Preparing while typing (work 184), at the level of the store: which composers
// ask for it, and what a send then reports. The SDK client is stubbed.

import { expect, it, vi } from 'vitest'
import type { Row } from '@opencomputer/sdk/computer'
import type { Host } from '../host'
import { NOWHERE } from '../host'

const ROW = {
  kind: 'session', id: 'cs_made', version: 1, title: 'Made', status: 'idle', owner: { id: 'usr_me' }, lastSeq: 0, lastText: null, lastTurn: null, lastAgentSeq: 0,
  asks: [], inbox: [], createdAt: '2026-12-01T00:00:00.000Z', lastActiveAt: '2026-12-01T00:00:00.000Z',
} as unknown as Row
let onEvents: (u: { events: unknown[]; hasEarlier: boolean }) => void = () => {}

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
      failures: signal(null),
      feed: () => ({
        subscribe: (cb: (f: object) => void) => {
          cb({ protocol: 1, org: 'o', subject: 'usr_me', from: null, to: '1', more: false, rows: [ROW], gone: [], version: 1 })
          return () => {}
        },
      }),
      read: () => Promise.resolve({ rows: [], capabilities: { models: [], modes: [], features: {} } }),
      mutate: () => ({ settled: Promise.resolve() }),
      events: () => ({ subscribe: (cb: typeof onEvents) => ((onEvents = cb), () => {}) }),
      deltas: () => signal(null),
      earlier: () => Promise.resolve(null),
      prefetch: () => Promise.resolve(null),
      send: () => ({ turnId: 'tn_x', settled: Promise.resolve() }),
      createSession: () => ({ id: 'cs_made', turnId: 'tn_y', settled: Promise.resolve() }),
      close: () => {},
    }),
  }
})

const { createSurface } = await import('./surface-store')
const { memoryStorage } = await import('@opencomputer/sdk/computer')
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function open() {
  const posts: { path: string; body?: string }[] = []
  const host = {
    platform: 'web',
    principal: { kind: 'member', subject: 'usr_me', org: 'o' },
    api: { fetch: (path: string, init?: RequestInit) => (posts.push({ path, body: init?.body as string | undefined }), Promise.resolve(new Response(JSON.stringify({ computer: 'waking' }), { status: 202 }))) },
    connect: () => ({}),
    notify: () => {},
    badge: () => {},
    openExternal: () => {},
    onOpen: () => {},
    location: { get: () => NOWHERE, set: () => {}, onChange: () => () => {} },
  } as unknown as Host
  const s = createSurface({ host, storage: memoryStorage(), visible: () => true, wake: () => () => {} })
  await settle()
  return { s, prepares: () => posts.filter((p) => p.path === '/prepare'), posts }
}

it('the start box asks once as its message is typed, with nothing of what is typed; a thread’s composer never does', async () => {
  const t = await open()
  t.s.setDraft('t:cs_1', 'and this')
  expect(t.prepares()).toHaveLength(0)
  t.s.setDraft('new', 'f')
  t.s.setDraft('new', 'fix the login')
  expect(t.prepares()).toEqual([{ path: '/prepare', body: undefined }])
  t.s.close()
})

it('a started thread’s turn reports it was new and prepared, and the thread is not counted as opened', async () => {
  const t = await open()
  t.s.setDraft('new', 'fix the login')
  await settle()
  t.s.start('fix the login', { open: true, draftKey: 'new' })
  expect(t.s.get().drafts.new).toBeUndefined()
  await settle()
  t.s.watch('cs_made')
  onEvents({ events: [{ type: 'turn.completed', turnId: 'tn_y', seq: 1, data: {} }], hasEarlier: false })
  await new Promise((r) => setTimeout(r, 150))
  const facts = t.posts.filter((p) => p.path === '/telemetry').map((p) => JSON.parse(p.body!) as { data: Record<string, number> })
  expect(facts).toHaveLength(1)
  expect(facts[0]).toMatchObject({ name: 'app.turn', data: { session_id: 'cs_made', turn_id: 'tn_y', new_thread: 1, prepare_woke: 1 } })
  for (const k of ['typing_ms', 'prepare_lead_ms', 'prepare_ms', 'done_ms']) expect(facts[0].data[k]).toBeGreaterThanOrEqual(0)
  expect(JSON.stringify(facts)).not.toContain('login')
  t.s.close()
})
