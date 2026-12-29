// @vitest-environment happy-dom
// An ask's controls: an approval that can be remembered or is a plan, a
// question answered in words, a secret typed and sent once, an account allowed.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ask } from '@opencomputer/sdk/computer'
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
  act(() => root.unmount())
  el.remove()
})

function draw(a: Ask) {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          <AskBlock ask={a} />
        </SurfaceContext.Provider>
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

  it('links to where another account is connected', async () => {
    surface.connectionOptions.mockResolvedValue(options())
    draw(connection)
    await vi.waitFor(() => expect(el.textContent).toContain('me@home.com'))
    const link = [...el.querySelectorAll('a')].find(
      (a) => a.textContent === 'Connect another account',
    )
    expect(link?.getAttribute('href')).toBe('/managed-agents/connections')
  })

  it('tells who can, and offers nothing to connect, when the person cannot allow it', async () => {
    surface.connectionOptions.mockResolvedValue(
      options({ name: 'Tracker', scopes: [], connections: [] }),
    )
    draw(connection)
    await vi.waitFor(() =>
      expect(el.textContent).toContain(
        'Only this thread’s owner can let it use Tracker.',
      ),
    )
    expect(el.querySelector('a')).toBeNull()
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
})
