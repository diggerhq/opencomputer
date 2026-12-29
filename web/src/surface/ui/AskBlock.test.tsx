// @vitest-environment happy-dom
// An ask's controls: an approval that can be remembered or is a plan, a
// question answered in words, a secret typed and sent once, an account allowed.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ask } from '@opencomputer/sdk/computer'
import { AuthContext } from '@/hooks/useAuth'
import * as connectors from '@/managed-agents/connectors/api'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import { AskBlock } from './AskBlock'

const ask = (over: Partial<Ask>): Ask => ({
  id: 'ask_1',
  sessionId: 'cs_1',
  turnId: 't_1',
  kind: 'approval',
  status: 'open',
  createdAt: '2026-11-26T00:00:00Z',
  closedAt: null,
  closedBy: null,
  answer: null,
  approval: null,
  question: null,
  secret: null,
  ...over,
})

let root: Root
let el: HTMLDivElement
let surface: {
  answer: ReturnType<typeof vi.fn>
  dismissAsk: ReturnType<typeof vi.fn>
  setSecret: ReturnType<typeof vi.fn>
  connectionOptions: ReturnType<typeof vi.fn>
  grantConnection: ReturnType<typeof vi.fn>
  host: { platform: string }
}

beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  surface = {
    answer: vi.fn(),
    dismissAsk: vi.fn(),
    setSecret: vi.fn(),
    connectionOptions: vi.fn(),
    grantConnection: vi.fn(),
    host: { platform: 'web' },
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  act(() => root.unmount())
  el.remove()
})

function draw(a: Ask) {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthContext.Provider
          value={
            { user: { id: 'user_me' } } as unknown as React.ContextType<
              typeof AuthContext
            >
          }
        >
          <SurfaceContext.Provider value={surface as unknown as Surface}>
            <AskBlock ask={a} />
          </SurfaceContext.Provider>
        </AuthContext.Provider>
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

describe('connection', () => {
  const connection = ask({
    kind: 'connection',
    connection: { service: 'gmail', reason: 'To read your inbox' },
  })
  const options = (over: object = {}) => ({
    service: 'gmail',
    name: 'Gmail',
    scopes: ['session', 'user'],
    connections: [
      { id: 'conn_1', label: 'me@work.com' },
      { id: 'conn_2', label: 'me@home.com' },
    ],
    ...over,
  })

  it('allows the picked account in all my threads', async () => {
    surface.connectionOptions.mockResolvedValue(options())
    surface.grantConnection.mockResolvedValue(undefined)
    draw(connection)
    await vi.waitFor(() => expect(el.textContent).toContain('me@home.com'))
    expect(el.textContent).toContain('Use Gmail here?')
    expect(el.textContent).toContain('To read your inbox')
    expect(surface.connectionOptions).toHaveBeenCalledWith('cs_1', 'gmail')
    const radio = (value: string) =>
      el.querySelector<HTMLButtonElement>(`[role="radio"][value="${value}"]`)!
    expect(radio('conn_1').getAttribute('aria-checked')).toBe('true')
    act(() => radio('conn_2').click())
    await act(() => Promise.resolve(button('In all my threads').click()))
    expect(surface.grantConnection).toHaveBeenCalledWith(
      'cs_1',
      { id: 'gmail', name: 'Gmail' },
      { connectionId: 'conn_2', scope: 'user' },
    )
    await vi.waitFor(() => expect(el.textContent).toContain('Allowed'))
  })

  it('allows only here with the account that was preselected', async () => {
    surface.connectionOptions.mockResolvedValue(options())
    surface.grantConnection.mockResolvedValue(undefined)
    draw(connection)
    await vi.waitFor(() => expect(el.textContent).toContain('me@home.com'))
    await act(() => Promise.resolve(button('Only here').click()))
    expect(surface.grantConnection).toHaveBeenCalledWith(
      'cs_1',
      { id: 'gmail', name: 'Gmail' },
      { connectionId: 'conn_1', scope: 'session' },
    )
  })

  describe('at a connector with no account to give yet', () => {
    const twitch = ask({
      kind: 'connection',
      connection: { service: 'cn_twitch', reason: 'To look at your streams' },
    })
    const none = {
      service: 'cn_twitch',
      name: 'Twitch',
      scopes: ['session', 'user'],
      connections: [],
    }
    const signedIn = {
      id: 'con_1',
      connector: 'cn_twitch',
      label: 'twitch',
      account: { id: 'a_1', name: 'streamer' },
      owner: 'user_me',
      state: 'review' as const,
      tools: { total: 2, approved: 0, changed: 0 },
      next: null,
    }

    it('offers to sign in from the card', async () => {
      surface.connectionOptions.mockResolvedValue(none)
      vi.spyOn(connectors, 'listConnections').mockResolvedValue([])
      draw(twitch)
      await vi.waitFor(() => button('Connect Twitch'))
      expect(el.textContent).toContain('Sign in to Twitch')
    })

    it('approves its tools and gives it here in one choice', async () => {
      surface.connectionOptions.mockResolvedValue(none)
      surface.grantConnection.mockResolvedValue(undefined)
      vi.spyOn(connectors, 'listConnections').mockResolvedValue([
        // Somebody else's account is not offered.
        { ...signedIn, id: 'con_other', owner: 'user_other' },
        signedIn,
      ])
      const definition = { name: 'get_streams' }
      vi.spyOn(connectors, 'getTools').mockResolvedValue({
        revision: 3,
        tools: [
          {
            name: 'a',
            digest: 'd_a',
            definition,
            state: 'held',
            previous: null,
          },
          {
            name: 'b',
            digest: 'd_b',
            definition,
            state: 'approved',
            previous: null,
          },
        ],
      })
      const choose = vi
        .spyOn(connectors, 'chooseTools')
        .mockResolvedValue({ revision: 4, tools: [] })
      draw(twitch)
      await vi.waitFor(() => expect(el.textContent).toContain('as streamer'))
      expect(el.textContent).toContain('approves its 2 tools')
      await act(() => Promise.resolve(button('Only here').click()))
      await vi.waitFor(() => expect(el.textContent).toContain('Allowed'))
      expect(choose).toHaveBeenCalledWith('con_1', 3, ['d_a'])
      expect(surface.grantConnection).toHaveBeenCalledWith(
        'cs_1',
        { id: 'cn_twitch', name: 'Twitch' },
        { connectionId: 'con_1', scope: 'session' },
      )
    })
  })
})
