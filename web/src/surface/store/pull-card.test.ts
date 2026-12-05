// @vitest-environment node
// A pull request's card in its track's side pane (work 155): a click on a
// pull request result on the track page opens it as a side pane tab, kept per
// track; Review, and any click off the track page, opens the whole review.
// The SDK client is stubbed: the store's side only.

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
const PR = 'res_1'
const LOOSE_PR = 'res_2'
const result = (id: string, sessionId: string) =>
  ({
    kind: 'result',
    id,
    version: 1,
    sessionId,
    type: 'pr',
    ref: 'https://github.com/o/r/pull/7',
    title: 'A change',
    state: 'open',
    stateAt: null,
    meta: null,
    pull: null,
  }) as unknown as ResultRow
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
  result(PR, SID),
  result(LOOSE_PR, LOOSE),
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

describe("a pull request's card in the side pane", () => {
  const pr = (s: ReturnType<typeof open>['s']) => s.get().rows.result.get(PR)!

  it("opens on the track page as the track's pr tab, the page staying", async () => {
    const { s, loc } = open({ ...NOWHERE, track: TID })
    await settle()
    s.toggleSide()
    s.openResult(pr(s))
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    expect(s.get().trackTab[TID]).toBe('pr')
    expect(s.get().trackPull[TID]).toBe(PR)
    expect(s.get().sideHidden).toBe(false)
    s.close()
  })

  it('Review opens the whole review over the track page', async () => {
    const { s, loc } = open({ ...NOWHERE, track: TID })
    await settle()
    s.openResult(pr(s))
    s.openReview(pr(s))
    expect(loc()).toEqual({ ...NOWHERE, track: TID, result: PR })
    // Back from the review, the card is where it was.
    s.closeResult()
    expect(loc()).toEqual({ ...NOWHERE, track: TID })
    expect(s.get().trackTab[TID]).toBe('pr')
    s.close()
  })

  it('opens the review at once off the track page, or from another track', async () => {
    const { s, loc } = open({ ...NOWHERE, thread: SID })
    await settle()
    s.openResult(pr(s))
    expect(loc()).toEqual({ ...NOWHERE, thread: SID, result: PR })
    expect(s.get().trackPull[TID]).toBeUndefined()
    s.openTrack(TID)
    s.openResult(s.get().rows.result.get(LOOSE_PR)!)
    expect(loc()).toEqual({ ...NOWHERE, track: TID, result: LOOSE_PR })
    s.close()
  })

  it('closes back to the Threads tab, beside a thread\'s details', async () => {
    const { s } = open({ ...NOWHERE, track: TID })
    await settle()
    s.openDetails(SID)
    s.openResult(pr(s))
    expect(s.get().trackThread[TID]).toBe(SID)
    s.closePull(TID)
    expect(s.get().trackTab[TID]).toBe('threads')
    expect(s.get().trackPull[TID]).toBeUndefined()
    expect(s.get().trackThread[TID]).toBe(SID)
    s.close()
  })
})
