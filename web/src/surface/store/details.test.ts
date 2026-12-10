// @vitest-environment node
// A thread's details in its track's side pane (work 155): a click on a thread
// in a track keeps the track page and opens the thread as a side pane tab,
// kept per track; a thread in no track opens on its own. The SDK client is
// stubbed: the store's side only.

import { describe, expect, it, vi } from 'vitest'
import type {
  FeedFrame,
  PlaceRow,
  ResultRow,
  Row,
  SessionRow,
} from '@opencomputer/sdk/computer'
import type { Host, Location } from '../host'
import { NOWHERE } from '../host'

const SID = 'cs_0000000000000001'
const LOOSE = 'cs_0000000000000002'
const TID = 'trk_1'
const session = (id: string) =>
  ({
    kind: 'session',
    id,
    version: 1,
    title: id,
    status: 'idle',
    lastSeq: 0,
    lastText: null,
    lastTurn: null,
    lastAgentSeq: 0,
    asks: [],
    blocked: false,
    inbox: [],
    machine: '',
    owner: { kind: 'member', id: 'usr_me', name: 'Me' },
    origin: {},
    settings: { model: null, effort: null, mode: 'default', speed: null },
    role: null,
  }) as unknown as SessionRow
const place = (id: string, trackId: string | null) =>
  ({
    kind: 'place',
    id,
    version: 1,
    sessionId: id,
    trackId,
    position: 1,
    doneAt: null,
    earlierAt: null,
    keep: false,
    attention: null,
    readySeq: null,
  }) as unknown as PlaceRow
const rows = [
  {
    kind: 'track',
    id: TID,
    version: 1,
    agentSession: 'cs_agent',
    name: 'T',
  } as unknown as Row,
  session(SID),
  place(SID, TID),
  session(LOOSE),
  place(LOOSE, null),
] as Row[]

vi.mock('@opencomputer/sdk/computer', async (actual) => {
  const sdk = await actual<typeof import('@opencomputer/sdk/computer')>()
  const signal = <T>(v: T) => ({ get: () => v, subscribe: () => () => {} })
  return {
    ...sdk,
    createClient: () => ({
      ready: Promise.resolve(),
      status: {
        get: () => 'online',
        subscribe: (cb: (s: string) => void) => (cb('online'), () => {}),
      },
      pending: () => signal([]),
      attachments: () => signal([]),
      failures: { subscribe: () => () => {} },
      feed: () => ({
        subscribe: (cb: (f: FeedFrame) => void) => {
          cb({
            protocol: 1,
            org: 'o',
            subject: 'usr_me',
            from: null,
            to: '1',
            more: false,
            rows,
            gone: [],
            version: 1,
          })
          return () => {}
        },
      }),
      read: () => Promise.resolve({ rows: [] }),
      mutate: () => ({ settled: Promise.resolve() }),
      events: () => ({ subscribe: () => () => {} }),
      deltas: () => ({ subscribe: () => () => {} }),
      close: () => {},
    }),
  }
})

const { createSurface } = await import('./surface-store')
const { detailsOf } = await import('./surface-state')
const { memoryStorage } = await import('@opencomputer/sdk/computer')

function open(at: Location) {
  let loc = at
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
      get: () => loc,
      set: (l: Location) => void (loc = l),
      onChange: () => () => {},
    },
  } as unknown as Host
  const s = createSurface({
    host,
    storage: memoryStorage(),
    visible: () => true,
  })
  return { s, loc: () => loc }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("a thread's details in the side pane", () => {
  it("opens on the track page, from anywhere, as the track's thread tab", async () => {
    const { s, loc } = open({ ...NOWHERE, thread: LOOSE })
    await settle()
    s.openDetails(SID)
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    expect(s.get().trackTab[TID]).toBe('thread')
    expect(s.get().trackThread[TID]).toBe(SID)
    expect(detailsOf(s.get())).toBe(SID)
    s.close()
  })

  it('opens the pane when it was collapsed', async () => {
    const { s } = open({ ...NOWHERE, track: TID })
    await settle()
    s.toggleSide()
    expect(
      detailsOf({
        ...s.get(),
        trackTab: { [TID]: 'thread' },
        trackThread: { [TID]: SID },
      }),
    ).toBeNull()
    s.openDetails(SID)
    expect(s.get().sideHidden).toBe(false)
    expect(detailsOf(s.get())).toBe(SID)
    s.close()
  })

  it('opens a thread in no track on its own', async () => {
    const { s, loc } = open({ ...NOWHERE, track: TID })
    await settle()
    s.openDetails(LOOSE)
    expect(loc()).toEqual({ ...NOWHERE, thread: LOOSE })
    s.close()
  })

  it('closes back to the Threads tab, and another tab keeps it for later', async () => {
    const { s } = open({ ...NOWHERE, track: TID })
    await settle()
    s.openDetails(SID)
    s.setTrackTab(TID, 'doc')
    expect(detailsOf(s.get())).toBeNull()
    expect(s.get().trackThread[TID]).toBe(SID)
    s.setTrackTab(TID, 'thread')
    expect(detailsOf(s.get())).toBe(SID)
    s.closeDetails(TID)
    expect(s.get().trackTab[TID]).toBe('threads')
    expect(s.get().trackThread[TID]).toBeUndefined()
    s.close()
  })

  it('is not shown on the full thread', async () => {
    const { s } = open({ ...NOWHERE, track: TID })
    await settle()
    s.openDetails(SID)
    s.openThread(SID)
    expect(detailsOf(s.get())).toBeNull()
    s.close()
  })
})

describe("a thread's device", () => {
  const device = (sessionId: string) =>
    ({ id: 'res_dev', sessionId, type: 'device', ref: '' }) as ResultRow

  it("opens as the track's Device tab, not beside the thread", async () => {
    const { s, loc } = open({ ...NOWHERE, thread: SID })
    await settle()
    s.openResult(device(SID))
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    expect(s.get().trackTab[TID]).toBe('device')
    expect(s.get().trackDevice[TID]).toBe(SID)
    s.closeDevice(TID)
    expect(s.get().trackTab[TID]).toBe('threads')
    expect(s.get().trackDevice[TID]).toBeUndefined()
    s.close()
  })

  it('opens beside a thread in no track', async () => {
    const { s, loc } = open({ ...NOWHERE, track: TID })
    await settle()
    s.openResult(device(LOOSE))
    expect(loc()).toEqual({ ...NOWHERE, thread: LOOSE })
    s.close()
  })
})
