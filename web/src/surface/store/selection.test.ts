// @vitest-environment node
// Selection in the store (work 171 §3.3, item 5): J, K and the arrows move by
// the list's order, held in the store, not by what happens to be drawn. The
// SDK client is stubbed: the store's side only.

import { describe, expect, it, vi } from 'vitest'
import type {
  FeedFrame,
  PlaceRow,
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
    owner: 'usr_me',
    position: 1,
    doneAt: null,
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
const { navKey } = await import('./list-rows')
const { memoryStorage } = await import('@opencomputer/sdk/computer')

function open(at: Location) {
  let loc = at
  // How each change of location was put in the host's history.
  const steps: ('push' | 'replace')[] = []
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
      set: (l: Location, o?: { replace?: boolean }) => {
        loc = l
        steps.push(o?.replace ? 'replace' : 'push')
      },
      onChange: () => () => {},
    },
  } as unknown as Host
  const s = createSurface({
    host,
    storage: memoryStorage(),
    visible: () => true,
  })
  return { s, loc: () => loc, steps }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('moving in the list', () => {
  it('walks the rows in the order the list draws them, and stays at its ends', async () => {
    const { s, loc } = open({ ...NOWHERE, thread: LOOSE })
    await settle()
    const walked = [1, -1, -1, 1].map((by) => navKey(s.move(by)!))
    expect(walked).toEqual([
      `thread:${LOOSE}`,
      `track:${TID}`,
      `track:${TID}`,
      // Selecting the track opened it in the list: its thread is next.
      `thread:${SID}`,
    ])
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    expect(detailsOf(s.get())).toBe(SID)
    s.close()
  })

  // Work 171 §3.3, item 12 (025 §8.12.5): Back leaves a screen; it never
  // walks through selections.
  it('replaces the place in history when the selection moves, and pushes when a row is opened', async () => {
    const { s, loc, steps } = open({ ...NOWHERE, thread: LOOSE })
    await settle()
    s.move(-1)
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    // The track's thread is its details: the place does not change.
    s.move(1)
    expect(steps).toEqual(['replace'])
    // A click on a row, a link, the palette: a step Back returns from.
    s.select({ kind: 'thread', id: LOOSE })
    s.openTrack(TID)
    s.openThread(LOOSE)
    expect(steps.slice(1)).toEqual(['push', 'push', 'push'])
    s.move(-1)
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    s.openStart()
    expect(steps.slice(4)).toEqual(['replace', 'push'])
    s.close()
  })

  it('starts from the last row going up when nothing is open', async () => {
    const { s, loc } = open({ ...NOWHERE, start: true })
    await settle()
    expect(s.move(-1)).toEqual({ kind: 'thread', id: LOOSE })
    expect(loc()).toEqual({ ...NOWHERE, thread: LOOSE })
    s.close()
  })

  it("selects a thread under its track as the track's details, and on its own on a phone", async () => {
    const { s, loc } = open({ ...NOWHERE, track: TID })
    await settle()
    if (!s.get().openTracks[TID]) s.toggleTrack(TID)
    expect(s.move(1)).toEqual({ kind: 'thread', id: SID, kid: true })
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    expect(detailsOf(s.get())).toBe(SID)
    s.select({ kind: 'thread', id: SID, kid: true }, { narrow: true })
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    s.closeDetails(TID)
    s.select({ kind: 'thread', id: SID, kid: true }, { narrow: true })
    expect(loc()).toEqual({ ...NOWHERE, thread: SID })
    s.close()
  })

  it('on a phone, selecting the open row puts its pane in front of the list', async () => {
    const { s, loc } = open({ ...NOWHERE, thread: LOOSE })
    await settle()
    if (s.get().listHidden) s.toggleList()
    s.select({ kind: 'thread', id: LOOSE }, { narrow: true })
    expect(s.get().listHidden).toBe(true)
    expect(loc()).toEqual({ ...NOWHERE, thread: LOOSE })
    s.close()
  })
})
