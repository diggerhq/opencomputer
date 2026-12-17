// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/errors'

const linkApi = vi.hoisted(() => ({
  openConnectionLink: vi.fn(),
  grantFromConnectionLink: vi.fn(),
}))
vi.mock('./computer-connect-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./computer-connect-api')>()),
  ...linkApi,
}))
const connectionsApi = vi.hoisted(() => ({
  getManagedAgentConnections: vi.fn(),
  linkManagedAgentConnection: vi.fn(),
}))
vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  ...connectionsApi,
}))

const { ComputerConnect } = await import('./ComputerConnect')

const view = {
  service: 'linear' as const,
  name: 'Linear',
  requestedBy: 'U1',
  threadUrl: 'https://acme.slack.com/archives/C1/p1001',
  scopes: ['session' as const],
  connections: [],
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  sessionStorage.clear()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

async function render(path = '/computer/connect?link=tok_1') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <ComputerConnect />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  for (let i = 0; i < 20; i++) await flush()
}

function button(label: string) {
  const found = [...document.querySelectorAll('button')].find(
    (el) => el.textContent?.trim() === label,
  )
  if (!found) throw new Error(`no button ${label}`)
  return found
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('the Connect page a Slack Grant button opens (work 080)', () => {
  it('offers to connect the service when the person has no connection', async () => {
    linkApi.openConnectionLink.mockResolvedValue(view)
    await render()
    expect(linkApi.openConnectionLink).toHaveBeenCalledWith('tok_1')
    expect(button('Connect Linear')).toBeTruthy()
    expect(sessionStorage.getItem('computer-connect-link')).toBe('tok_1')
  })

  it('grants the chosen connection and sends the person back to the thread', async () => {
    linkApi.openConnectionLink.mockResolvedValue({
      ...view,
      scopes: ['session', 'user'],
      connections: [
        { id: 'c1', label: 'linear', displayName: 'Acme' },
        { id: 'c2', label: 'linear-2', displayName: null },
      ],
    })
    linkApi.grantFromConnectionLink.mockResolvedValue({ granted: true })
    await render()
    expect(container.textContent).toContain('All my threads')
    act(() => {
      container.querySelector<HTMLInputElement>('input[value="c2"]')!.click()
    })
    act(() => button('Grant to this thread').click())
    for (let i = 0; i < 10; i++) await flush()
    expect(linkApi.grantFromConnectionLink).toHaveBeenCalledWith(
      'tok_1',
      'c2',
      'session',
    )
    expect(container.textContent).toContain('Linear is granted')
    expect(sessionStorage.getItem('computer-connect-link')).toBeNull()
  })

  it('offers only this thread when the person is not the one who clicked', async () => {
    linkApi.openConnectionLink.mockResolvedValue({
      ...view,
      connections: [{ id: 'c1', label: 'linear', displayName: null }],
    })
    await render()
    expect(container.textContent).not.toContain('All my threads')
  })

  it('says why a link cannot be used', async () => {
    linkApi.openConnectionLink.mockRejectedValue(
      new ApiError(
        'This link has expired or was used. Click Grant in the thread again for a new one.',
        404,
      ),
    )
    await render()
    expect(container.textContent).toContain(
      'This link has expired or was used.',
    )
  })

  it('explains where the page comes from when opened without a link', async () => {
    await render('/computer/connect')
    expect(linkApi.openConnectionLink).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Grant button in a Slack thread')
  })
})
