// @vitest-environment node
// What home's box starts: a thread, unless a bot was chosen for what is written in it. One started by
// accident would stay in the list and be told every message as its standing work.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Host, Location } from '../host'
import { NOWHERE } from '../host'

const calls: string[] = []
const signal = <T,>(v: T) => ({ get: () => v, subscribe: () => () => {} })

vi.mock('@opencomputer/sdk/computer', async (actual) => ({
  ...(await actual<typeof import('@opencomputer/sdk/computer')>()),
  createClient: () => ({
    ready: Promise.resolve(),
    status: signal('online'),
    pending: () => signal([]),
    attachments: () => signal([]),
    failures: { subscribe: () => () => {} },
    feed: () => ({ subscribe: () => () => {} }),
    read: () => Promise.resolve({ rows: [] }),
    bots: {
      create: () => (calls.push('bot'), Promise.resolve({ id: 'bot_new' })),
      conversations: { open: (bot: string) => (calls.push(`conversation ${bot}`), Promise.resolve({ sessionId: 'cs_mine' })) },
    },
    send: (sid: string) => (calls.push(`send ${sid}`), { turnId: 'tn_1', settled: Promise.resolve() }),
    events: () => ({ subscribe: () => () => {} }),
    held: () => Promise.resolve(null),
    prefetch: () => Promise.resolve(),
    deltas: () => ({ subscribe: () => () => {} }),
    close: () => {},
  }),
}))

const { createSurface } = await import('./surface-store')
const { startWith } = await import('../ui/start-thread')
const { memoryStorage } = await import('@opencomputer/sdk/computer')

let close = () => {}
afterEach(() => {
  vi.unstubAllGlobals()
  close()
})

function open() {
  let moved: (loc: Location) => void = () => {}
  const host = {
    platform: 'web',
    principal: { kind: 'member', subject: 'usr_me', org: 'o' },
    api: { fetch: () => Promise.reject(new Error('stubbed')) },
    connect: () => ({}),
    notify: () => {},
    badge: () => {},
    openExternal: () => {},
    onOpen: () => {},
    location: { get: () => NOWHERE, set: () => {}, onChange: (cb: typeof moved) => ((moved = cb), () => {}) },
  } as unknown as Host
  const s = createSurface({ host, storage: memoryStorage(), visible: () => true, focused: () => true, wake: () => () => {} })
  close = () => s.close()
  return { s, back: () => moved({ ...NOWHERE, thread: 'cs_1' }) }
}

describe('what home starts', () => {
  it('is a bot once chosen, in the box or from the list', () => {
    const { s } = open()
    s.setScope(null, true)
    expect(s.get().startBot).toBe(true)
    s.setScope(null)
    expect(s.get().startBot).toBe(false)
    s.setScope('cs_1')
    s.openStart(true)
    expect(s.get()).toMatchObject({ startBot: true, scope: null })
    s.setScope('cs_1')
    expect(s.get().startBot).toBe(false)
  })

  const ways: [string, (o: ReturnType<typeof open>) => void][] = [
    ['New', ({ s }) => s.openStart()],
    ['a thread opened', ({ s }) => s.openThread('cs_1')],
    ["the browser's back", ({ back }) => back()],
  ]
  for (const [name, way] of ways)
    it(`stays a bot through ${name} while something is written, and is a thread again when nothing is`, () => {
      const o = open()
      o.s.openStart(true)
      o.s.setDraft('new', 'Look after our releases')
      way(o)
      expect(o.s.get().startBot).toBe(true)
      o.s.setDraft('new', ' ')
      way(o)
      expect(o.s.get().startBot).toBe(false)
    })

  it('is a thread once an example takes the place of the text, and stays a bot when it is added to what the person wrote', () => {
    const { s } = open()
    vi.stubGlobal('document', { querySelector: () => null }) // no box is drawn here to focus
    const ours = ['Every morning: ', 'Every Monday: ']
    s.openStart(true)
    startWith(s, ours[0], ours, (change) => change())
    expect(s.get().startBot).toBe(false)
    s.setScope(null, true)
    startWith(s, ours[1], ours, (change) => change())
    expect(s.get()).toMatchObject({ startBot: false, drafts: { new: ours[1] } })
    s.setScope(null, true)
    s.setDraft('new', 'Look after our releases')
    startWith(s, ours[0], ours, (change) => change())
    expect(s.get().startBot).toBe(true)
  })

  it('is a thread again after a bot was started', async () => {
    const { s } = open()
    s.openStart(true)
    s.setDraft('new', 'Look after our releases')
    expect(s.get().startBot).toBe(true)
    await s.startBot('Look after our releases')
    // The bot is made, then the person's conversation with it, and what they wrote goes there (design 028 4.1).
    expect(calls).toEqual(['bot', 'conversation bot_new', 'send cs_mine'])
    expect(s.get().startBot).toBe(false)
  })
})
