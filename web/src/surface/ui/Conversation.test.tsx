// @vitest-environment happy-dom
// The conversation's seam (work 171 §3.3, 025 §8.12.2-3): it draws from the
// session's log and what it is given, over a store that holds no track and no
// place rows at all, and a session's view is drawn under a header that is not
// its own.

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpRow, PlaceRow, SessionRow } from '@opencomputer/sdk/computer'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SurfaceContext } from '../hooks'
import type { State } from '../store/surface-state'
import type { Surface } from '../store/surface-store'
import { createViews } from '../store/views'
import {
  dock,
  opLines,
  sessionItems,
  type Item,
  type LinesScope,
  type Names,
} from '../store/transcript'
import { Conversation } from './Conversation'
import { useWorking } from './session-working'
import { SessionView } from './SessionView'

const SID = 'cs_1'
const names: Names = {
  area: (id) => `area ${id}`,
  work: (id) => `work ${id}`,
  session: (id) => `session ${id}`,
  me: 'user:usr_me',
}
const op = (over: Partial<OpRow>): OpRow =>
  ({
    kind: 'op',
    id: 'op_1',
    version: 1,
    name: 'thread.place',
    by: 'agent:cs_agent',
    sessionId: SID,
    trackId: null,
    at: 1000,
    undoneBy: null,
    inverse: null,
    args: { sid: SID, trackId: 'trk_1' },
    ...over,
  }) as OpRow
const session = (over: Partial<SessionRow> = {}) =>
  ({
    kind: 'session',
    id: SID,
    version: 1,
    title: 'A session',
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
    ...over,
  }) as unknown as SessionRow
const place = () =>
  ({
    kind: 'place',
    id: SID,
    version: 1,
    sessionId: SID,
    trackId: null,
    position: 1,
    doneAt: null,
    earlierAt: null,
    keep: false,
    attention: null,
    readySeq: null,
  }) as unknown as PlaceRow

describe('the lines of a conversation, by scope', () => {
  const move = op({})
  const made = op({
    id: 'op_2',
    name: 'track.create',
    trackId: 'trk_1',
    args: { tid: 'trk_1' },
  })

  it('a session draws the lines of its own ops, with the names it is given', () => {
    const lines = opLines([move, made], { of: 'session', session: SID }, names)
    expect(lines.map((l) => l.kind === 'line' && l.text)).toEqual([
      'Moved to the track **area trk_1**',
      'Now in the track **area trk_1**',
    ])
    expect(
      opLines([move], { of: 'session', session: 'cs_other' }, names),
    ).toEqual([])
  })

  it('an area draws the lines of its own ops, in its session', () => {
    const scope: LinesScope = { of: 'area', session: 'cs_agent', area: 'trk_1' }
    const joined = op({ trackId: 'trk_1' })
    expect(opLines([joined, move], scope, names)).toMatchObject([
      { kind: 'line', text: '**session cs_1** joined' },
    ])
    expect(opLines([joined], { ...scope, area: 'trk_2' }, names)).toEqual([])
  })

  it('work is read as a session until something produces it', () => {
    expect(
      opLines([move], { of: 'work', session: SID, work: 'w_1' }, names),
    ).toEqual(opLines([move], { of: 'session', session: SID }, names))
  })

  it('a session that joined is an item of its own, where it joined', () => {
    expect(
      sessionItems([{ id: 'cs_2', at: '2026-01-01T00:00:00.000Z' }]),
    ).toEqual([
      {
        kind: 'sessions',
        key: 'th:cs_2',
        ids: 'cs_2',
        at: '2026-01-01T00:00:00.000Z',
      },
    ])
  })

  it('what the agent has not read waits apart from the conversation', () => {
    const user = (key: string, state: string) =>
      ({ kind: 'user', key, state, at: '', text: '' }) as unknown as Item
    const all = [user('a', 'sent'), user('b', 'waiting'), user('c', 'sending')]
    expect(dock(all, false).waiting.map((i) => i.key)).toEqual(['b'])
    expect(dock(all, true).waiting.map((i) => i.key)).toEqual(['b', 'c'])
    expect(dock(all, true).items.map((i) => i.key)).toEqual(['a'])
  })
})

let root: Root
let el: HTMLDivElement
let store: StoreApi<State>
let surface: Record<string, unknown>

// A store with the given rows and nothing else: a read of a kind of row that
// is not given throws.
function open(rows: Record<string, Map<string, unknown>>, over = {}) {
  store = createStore<State>(
    () =>
      ({
        me: 'usr_me',
        rows,
        convos: {},
        pending: [],
        attachments: [],
        drafts: {},
        draftAttachments: {},
        canAttach: true,
        missing: {},
        unopened: {},
        unmerged: {},
        previewsHidden: false,
        ...over,
      }) as unknown as State,
  )
  surface = {
    store,
    me: 'usr_me',
    get: () => store.getState(),
    watch: vi.fn(() => () => {}),
    host: { platform: 'desktop' },
    views: createViews(),
    capabilities: () => new Promise(() => {}),
    setDraft: vi.fn(),
    stop: vi.fn(),
    undo: vi.fn(),
    deleteThread: vi.fn(),
    retryThread: vi.fn(),
  }
}

function draw(node: ReactNode) {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <SurfaceContext.Provider value={surface as unknown as Surface}>
            {node}
          </SurfaceContext.Provider>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  )
}

const button = (label: string) => {
  const b = [...el.querySelectorAll('button')].find(
    (x) => x.textContent === label,
  )
  if (!b) throw new Error(`no button ${label}`)
  return b
}
const click = (b: HTMLElement) =>
  void act(() => b.dispatchEvent(new MouseEvent('click', { bubbles: true })))

beforeEach(() => {
  // happy-dom lays nothing out: give the list a view to draw its rows in.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  vi.restoreAllMocks()
})

describe('the conversation, from what it is given', () => {
  const SESSION: LinesScope = { of: 'session', session: SID }
  const rows = () => ({
    session: new Map([[SID, session()]]),
    op: new Map([['op_1', op({})]]),
  })

  it('draws a line and its Undo with no track and no place row in the store', () => {
    open(rows())
    const onUndo = vi.fn()
    draw(
      <Conversation
        sid={SID}
        lines={SESSION}
        names={names}
        sessions={() => null}
        onUndo={onUndo}
        head={<p data-head>The start</p>}
        foot={<p data-foot>The end</p>}
      />,
    )
    expect(el.textContent).toContain('Moved to the track area trk_1')
    expect(el.querySelector('[data-head]')).not.toBeNull()
    expect(el.querySelector('[data-foot]')).not.toBeNull()
    click(button('Undo'))
    expect(onUndo).toHaveBeenCalledWith('op_1')
  })

  it('shows what the caller asks in place of Undo', () => {
    open(rows())
    draw(
      <Conversation
        sid={SID}
        lines={SESSION}
        names={names}
        sessions={() => null}
        onUndo={() => {}}
        undoing={(id) => <span data-asking>{` · asking about ${id}`}</span>}
      />,
    )
    expect(el.querySelector('[data-asking]')?.textContent).toBe(
      ' · asking about op_1',
    )
    expect(() => button('Undo')).toThrow()
  })

  it('has the caller draw the sessions that joined, as one group', () => {
    open({ session: new Map([[SID, session()]]), op: new Map() })
    const sessions = vi.fn((ids: string[]) => (
      <ul data-joined>{ids.join(' ')}</ul>
    ))
    const joined = [
      { id: 'cs_2', at: '2026-01-01T00:00:00.000Z' },
      { id: 'cs_3', at: '2026-01-01T00:00:01.000Z' },
    ]
    draw(
      <Conversation
        sid={SID}
        lines={{ of: 'area', session: SID, area: 'trk_1' }}
        names={names}
        sessions={sessions}
        onUndo={() => {}}
        joined={joined}
      />,
    )
    expect(el.querySelector('[data-joined]')?.textContent).toBe('cs_2 cs_3')
    expect(sessions).toHaveBeenCalledWith(
      ['cs_2', 'cs_3'],
      '2026-01-01T00:00:00.000Z',
    )
  })
})

describe("a session's view", () => {
  const SESSION: LinesScope = { of: 'session', session: SID }
  function Header() {
    return <header data-working={String(useWorking())}>Its header</header>
  }
  const rows = (s: SessionRow) => ({
    session: new Map([[SID, s]]),
    place: new Map([[SID, place()]]),
    op: new Map([['op_1', op({})]]),
    track: new Map(),
    read: new Map(),
    result: new Map(),
    proposal: new Map(),
    machine: new Map(),
  })

  it('draws the header and the side it is given around the conversation and the composer', () => {
    open(rows(session({ status: 'running' })))
    draw(
      <SessionView
        sid={SID}
        header={<Header />}
        side={<aside data-side />}
        lines={SESSION}
        foot={<p data-foot>A proposal</p>}
      />,
    )
    const row = el.querySelector('[data-pane-row=thread]')!
    const pane = row.querySelector('[data-pane=thread]')!
    expect(pane.querySelector('header')?.dataset.working).toBe('true')
    expect(pane.textContent).toContain('Moved to the track a track')
    expect(pane.querySelector('[data-foot]')).not.toBeNull()
    expect(
      pane.querySelector('[data-slot=composer], [contenteditable]'),
    ).not.toBeNull()
    expect(row.querySelector(':scope > [data-side]')).not.toBeNull()
  })

  it('is the pane alone with no side, and says so when the session is not there', () => {
    open(rows(session()))
    draw(<SessionView sid={SID} header={<Header />} lines={SESSION} />)
    expect(el.querySelector('[data-pane-row]')).toBeNull()
    expect(el.querySelector('header')?.dataset.working).toBe('false')
    act(() => store.setState({ missing: { cs_gone: true } }))
    draw(<SessionView sid="cs_gone" header={<Header />} lines={SESSION} />)
    expect(el.querySelector('[data-missing]')?.textContent).toBe(
      'This thread was not found.',
    )
    expect(el.querySelector('header')).toBeNull()
  })
})
