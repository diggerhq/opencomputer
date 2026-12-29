// @vitest-environment happy-dom
// The reader's chat with a teammate's bot, which the feed says nothing of but the chat itself.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { Refused, type Row } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../../hooks'
import { Draft, emptyRows } from '../../store/rows'
import type { Surface } from '../../store/surface-store'
import { ThreadPane } from '../ThreadPane'

vi.mock('../Conversation', () => ({ Conversation: () => <p>the chat</p> }))
vi.mock('../Composer', () => ({ Composer: () => <textarea /> }))
vi.mock('../LiveStatus', () => ({ LiveStatus: () => null }))
vi.mock('../Receipts', () => ({ Receipts: () => null }))
vi.mock('../Tray', () => ({ Tray: () => null }))
vi.mock('../SidePane', () => ({ SidePane: () => null }))

const NOTICE = 'Dana can read this chat.'
const CARD = {
  id: 'cs_danabot',
  name: 'Releases',
  summary: null,
  state: 'published',
  maker: { id: 'usr_dana', name: 'Dana' },
  canUse: [],
  notice: NOTICE,
  createdAt: '2026-12-01T00:00:00Z',
  endedAt: null,
}
let root: Root
const card = vi.fn()
const talkWith = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  document.body.append(document.createElement('div'))
  root = createRoot(document.body.firstElementChild!)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

const open = async (sid: string) => {
  const d = new Draft(emptyRows())
  d.set({
    kind: 'session',
    id: 'cs_chat',
    version: 1,
    title: 'The export fix',
    owner: { id: 'usr_dana', name: 'Dana' },
    status: 'idle',
    inbox: [],
    asks: [],
    lastAgentSeq: 0,
    parentSession: 'cs_danabot',
    conversation: 'user:usr_me',
    createdAt: '2026-12-01T00:00:00Z',
    lastActiveAt: '2026-12-01T00:00:00Z',
  } as unknown as Row)
  const state = {
    rows: d.done(),
    me: 'usr_me',
    bots: {},
    drafts: {},
    loc: { thread: sid },
    missing: {},
    unopened: {},
    arrive: null,
    pending: [],
    convos: {},
    attachments: [],
    refused: {},
  }
  const surface = {
    store: createStore(() => state),
    get: () => state,
    me: 'usr_me',
    host: { platform: 'web' },
    watch: () => () => {},
    markRead: () => {},
    setDraft: () => {},
    bots: { card },
    talkWith,
  }
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          <ThreadPane sid={sid} />
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    ),
  )
  for (let i = 0; i < 3; i++)
    await act(() => new Promise<void>((done) => setTimeout(done, 20)))
}
const said = () => document.body.textContent ?? ''
const box = () => document.querySelector('textarea')

it('says who reads it above the box, opened by the chat’s own id', async () => {
  card.mockResolvedValue(CARD)
  talkWith.mockResolvedValue({ sid: 'cs_chat', closed: null })
  await open('cs_chat')
  expect(card).toHaveBeenCalledWith('cs_danabot')
  expect(said()).toContain('the chat')
  expect(said()).toContain(NOTICE)
  expect(box()).not.toBeNull()
})

it('keeps the chat to read for one taken out, who is given no card', async () => {
  card.mockRejectedValue(new Refused('not_found', 'x'))
  talkWith.mockResolvedValue({ sid: 'cs_chat', closed: 'not_in_audience' })
  await open('cs_chat')
  expect(said()).toContain('the chat')
  expect(said()).toContain('You can read this chat but no longer write in it.')
  expect(said()).toContain('Dana changed who can talk to it.')
  expect(box()).toBeNull()
})

it('says why it could not be opened, not that it is gone', async () => {
  card.mockRejectedValue(new TypeError('fetch failed'))
  await open('cs_chat')
  expect(said()).toContain('The service is not reachable right now.')
  expect(said()).toContain('Try again')
})
